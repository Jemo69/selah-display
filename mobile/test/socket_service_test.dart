import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricdisplay_mobile/core/config.dart';
import 'package:lyricdisplay_mobile/core/models.dart';
import 'package:lyricdisplay_mobile/core/pairing_store.dart';
import 'package:lyricdisplay_mobile/core/socket_service.dart';
import 'package:lyricdisplay_mobile/state/providers.dart';

void main() {
  // Regression for the missed-phase race: connectionPhaseProvider used a
  // broadcast stream with no replay, so subscribers added after the
  // `connected` event fired saw `disconnected` forever — the banner stuck
  // even though the socket was healthy. The listener API must deliver the
  // current status at subscription time, always.
  test('addListener receives current status immediately', () {
    final service = SocketService();
    addTearDown(service.dispose);

    ConnectionStatus? received;
    void listener(ConnectionStatus s) => received = s;

    // No connect() call: initial status must still arrive synchronously.
    service.addListener(listener);
    expect(received, isNotNull);
    expect(received!.phase, ConnectionPhase.disconnected);
    expect(service.status.phase, ConnectionPhase.disconnected);
    expect(service.status.isConnected, isFalse);

    service.removeListener(listener);
  });

  test('status snapshot stays consistent for late listeners', () {
    final service = SocketService();
    addTearDown(service.dispose);

    final seen = <ConnectionStatus>[];
    service.addListener(seen.add);
    expect(seen, hasLength(1));
    // Snapshot and pushed value agree — no stale/disagreement window.
    expect(seen.single.phase, service.status.phase);
  });

  group('heartbeat liveness', () {
    test('stale heartbeat ack threshold is two heartbeat intervals', () {
      final service = SocketService();
      addTearDown(service.dispose);
      final now = DateTime(2026, 1, 1, 12, 0, 0);

      expect(service.isHeartbeatStale(now), isFalse);
      service.onHeartbeatAck(now.subtract(AppConfig.heartbeatInterval));
      expect(service.isHeartbeatStale(now), isFalse);
      service.onHeartbeatAck(
          now.subtract(AppConfig.heartbeatInterval * 2 - const Duration(seconds: 1)));
      expect(service.isHeartbeatStale(now), isFalse);
      service.onHeartbeatAck(now.subtract(AppConfig.heartbeatInterval * 2));
      expect(service.isHeartbeatStale(now), isTrue);
    });

    test('stale connection emits reconnecting once and recovers on ack', () {
      final service = SocketService();
      addTearDown(service.dispose);
      final statuses = <ConnectionStatus>[];
      service.addListener(statuses.add);
      statuses.clear();

      final now = DateTime(2026, 1, 1, 12, 0, 0);
      service.onHeartbeatAck(now.subtract(AppConfig.heartbeatInterval * 3));
      expect(service.checkHeartbeatLiveness(now), isTrue);
      expect(statuses, hasLength(1));
      expect(statuses.single.phase, ConnectionPhase.reconnecting);
      expect(statuses.single.isConnected, isFalse);

      // Subsequent stale ticks do not spam status changes.
      expect(service.checkHeartbeatLiveness(now), isTrue);
      expect(statuses, hasLength(1));

      service.onHeartbeatAck(now);
      expect(service.isHeartbeatStale(now), isFalse);
      expect(statuses, hasLength(2));
      expect(statuses.last.phase, ConnectionPhase.connected);
      expect(service.checkHeartbeatLiveness(now), isFalse);
      expect(statuses, hasLength(2));
    });

    test('disconnect clears heartbeat staleness', () {
      final service = SocketService();
      addTearDown(service.dispose);
      service.onHeartbeatAck(
          DateTime.now().subtract(AppConfig.heartbeatInterval * 3));
      expect(service.isHeartbeatStale(), isTrue);
      service.disconnect();
      expect(service.isHeartbeatStale(), isFalse);
      expect(service.checkHeartbeatLiveness(), isFalse);
    });
  });

  group('SessionNotifier realtime wiring', () {
    SavedConnection connection(String host, int port) => SavedConnection(
          serverName: 'Test',
          host: host,
          port: port,
          token: 'jwt',
          deviceId: 'mobile_test',
        );

    test('build auto-connects using the saved pairing', () async {
      final saved = connection('127.0.0.1', 1);
      final store = _MemoryPairingStore(saved);
      final container = ProviderContainer(overrides: [
        pairingStoreProvider.overrideWithValue(store),
      ]);
      addTearDown(container.dispose);

      final session = await container.read(sessionProvider.future);
      expect(session.connection, saved);
      await pumpEventQueue();
      // Auto-connect actually started (not left in disconnected).
      expect(container.read(connectionStatusProvider).phase,
          isNot(ConnectionPhase.disconnected));
    });

    test('pair rethrows SocketConnectFailure and clears stale server state',
        () async {
      final container = ProviderContainer(overrides: [
        pairingStoreProvider.overrideWithValue(_MemoryPairingStore(null)),
      ]);
      addTearDown(container.dispose);
      await container.read(sessionProvider.future);

      // Establish an initial (failed) pairing to a different server.
      await expectLater(
        container
            .read(sessionProvider.notifier)
            .pair(connection('127.0.0.1', 4000)),
        throwsA(isA<SocketConnectFailure>()),
      );
      container.read(showStateProvider.notifier).state =
          const ShowState(fileName: 'Old Song');
      container
          .read(scheduleProvider.notifier)
          .ingest(const ScheduleSnapshot(name: 'Old Schedule'));

      await expectLater(
        container
            .read(sessionProvider.notifier)
            .pair(connection('127.0.0.1', 1)),
        throwsA(isA<SocketConnectFailure>()),
      );
      expect(container.read(sessionProvider).value!.connectError, isNotNull);
      expect(container.read(showStateProvider).fileName, isEmpty);
      expect(container.read(scheduleProvider).name, isEmpty);
    });
  });

  group('ShowStateNotifier real events', () {
    test('handles tickerUpdate, outputToggle, contentModeUpdate, stream and errors',
        () async {
      final fake = _FakeSocketService();
      final container = ProviderContainer(overrides: [
        socketServiceProvider.overrideWithValue(fake),
      ]);
      addTearDown(container.dispose);
      await container.read(showStateProvider.notifier).attach(
            const SavedConnection(
              serverName: 'Test',
              host: '127.0.0.1',
              port: 4000,
              token: 'jwt',
              deviceId: 'mobile_test',
            ),
          );

      Future<void> push(String name, Object? data) async {
        fake.push(name, data);
        await pumpEventQueue();
      }

      await push('tickerUpdate', {
        'queue': [
          {'id': 't1', 'text': 'Welcome'},
        ],
        'activeId': 't1',
        'active': {'id': 't1', 'text': 'Welcome'},
      });
      expect(container.read(showStateProvider).tickerQueue.single.text,
          'Welcome');
      expect(container.read(showStateProvider).tickerActiveId, 't1');

      await push('tickerUpdate', {'queue': [], 'activeId': null, 'active': null});
      expect(container.read(showStateProvider).tickerQueue, isEmpty);
      expect(container.read(showStateProvider).tickerActiveId, isNull);

      await push('outputToggle', {'isOutputOn': false});
      expect(container.read(showStateProvider).showControl,
          ShowControlState.blackout);

      await push('contentModeUpdate', {
        'mode': 'bible',
        'bibleVersion': 'ESV',
        'fileName': 'John 3:16',
      });
      expect(container.read(showStateProvider).contentMode, 'bible');
      expect(container.read(showStateProvider).bibleVersion, 'ESV');
      expect(container.read(showStateProvider).fileName, 'John 3:16');

      await push('individualOutputToggle', {'output': 'stream', 'enabled': false});
      expect(container.read(showStateProvider).streamEnabled, isFalse);

      await push('showStateError', 'state must be one of LIVE, CLEAR');
      expect(container.read(lastServerErrorProvider),
          'state must be one of LIVE, CLEAR');
    });
  });

  group('isAuthConnectError', () {
    test('flags token rejections from the server auth middleware', () {
      expect(isAuthConnectError('Invalid or expired token'), isTrue);
      expect(isAuthConnectError('Authentication token required'), isTrue);
    });

    test('does not flag network/transport failures', () {
      expect(isAuthConnectError('websocket error'), isFalse);
      expect(isAuthConnectError('timeout'), isFalse);
    });
  });

  group('native transport handshake', () {
    // Regression for socket_io_client 3.1.6 on dart:io: passing
    // ['polling', 'websocket'] creates a WebSocketTransport with
    // ?transport=polling, which Engine.IO v4 immediately closes.
    test('connects using transport=websocket on native dart:io', () async {
      final seenTransports = <String?>[];
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));

      final sub = server.listen((req) async {
        if (WebSocketTransformer.isUpgradeRequest(req)) {
          final transport = req.uri.queryParameters['transport'];
          seenTransports.add(transport);
          final ws = await WebSocketTransformer.upgrade(req);
          if (transport != 'websocket') {
            await ws.close();
            return;
          }
          ws.add(
            '0{"sid":"test-sid","upgrades":[],"pingInterval":25000,'
            '"pingTimeout":20000,"maxPayload":100000}',
          );
          ws.listen((frame) {
            if (frame is String && frame.startsWith('40')) {
              ws.add('40{"sid":"test-nsp-sid"}');
            }
          });
        } else {
          req.response.statusCode = HttpStatus.badRequest;
          await req.response.close();
        }
      });
      addTearDown(sub.cancel);

      final service = SocketService();
      addTearDown(service.dispose);

      await service.connect(
        host: server.address.address,
        port: server.port,
        token: 'valid-jwt',
      );
      expect(seenTransports, equals(['websocket']));
      expect(service.status.isConnected, isTrue);
    });

    test('onConnect asks for the light snapshot once via clientConnect', () async {
      final emitted = <List<dynamic>>[];
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));

      final sub = server.listen((req) async {
        if (!WebSocketTransformer.isUpgradeRequest(req)) {
          req.response.statusCode = HttpStatus.badRequest;
          await req.response.close();
          return;
        }
        if (req.uri.queryParameters['transport'] != 'websocket') {
          await WebSocketTransformer.upgrade(req).then((ws) => ws.close());
          return;
        }
        final ws = await WebSocketTransformer.upgrade(req);
        ws.add(
          '0{"sid":"test-sid","upgrades":[],"pingInterval":25000,'
          '"pingTimeout":20000,"maxPayload":100000}',
        );
        ws.listen((frame) {
          if (frame is! String) return;
          if (frame.startsWith('40')) {
            ws.add('40{"sid":"test-nsp-sid"}');
          } else if (frame.startsWith('42')) {
            emitted.add(jsonDecode(frame.substring(2)) as List<dynamic>);
          }
        });
      });
      addTearDown(sub.cancel);

      final service = SocketService();
      addTearDown(service.dispose);

      await service.connect(
        host: server.address.address,
        port: server.port,
        token: 'valid-jwt',
      );
      await pumpEventQueue();

      expect(emitted, [
        ['clientConnect', {'type': 'mobile', 'light': true}],
        ['requestSchedule'],
      ]);
    });
  });
}

class _FakeSocketService extends SocketService {
  final _controller = StreamController<SocketEvent>.broadcast();

  @override
  Stream<SocketEvent> get events => _controller.stream;

  @override
  Future<void> connect({
    required String host,
    required int port,
    required String token,
  }) async {}

  void push(String name, Object? data) =>
      _controller.add(SocketEvent(name, data));

  @override
  void dispose() {
    _controller.close();
    super.dispose();
  }
}

class _MemoryPairingStore implements PairingStore {
  _MemoryPairingStore(this.stored);
  SavedConnection? stored;

  @override
  Future<SavedConnection?> load() async => stored;

  @override
  Future<void> save(SavedConnection connection) async => stored = connection;

  @override
  Future<void> clear() async => stored = null;
}
