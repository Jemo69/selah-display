import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricdisplay_mobile/core/discovery_service.dart';
import 'package:lyricdisplay_mobile/core/models.dart';
import 'package:lyricdisplay_mobile/features/discovery/discovery_controller.dart';
import 'package:lyricdisplay_mobile/state/providers.dart';

class FakeDiscoveryService extends DiscoveryService {
  FakeDiscoveryService(this.results);

  List<DiscoveredServer> results;
  String? verifiedHost;
  int? verifiedPort;
  bool failVerify = false;

  @override
  Future<List<DiscoveredServer>> discover() async => results;

  @override
  Future<DiscoveredServer?> verifyHost(String host, int port) async {
    verifiedHost = host;
    verifiedPort = port;
    if (failVerify) return null;
    return DiscoveredServer(name: 'Sanctuary PC', host: host, port: port);
  }
}

const _server =
    DiscoveredServer(name: 'Sanctuary PC', host: '192.168.1.50', port: 4000);

ProviderContainer _container(FakeDiscoveryService fake) => ProviderContainer(
      overrides: [discoveryServiceProvider.overrideWithValue(fake)],
    );

void main() {
  group('DiscoveryNotifier.scan', () {
    test('empty rescan keeps the last good server list', () async {
      final fake = FakeDiscoveryService([_server]);
      final container = _container(fake);
      addTearDown(container.dispose);

      await container.read(discoveryProvider.notifier).scan();
      expect(container.read(discoveryProvider).servers, [_server]);

      // Transient miss (e.g. Wi-Fi hiccup): list must survive.
      fake.results = [];
      await container.read(discoveryProvider.notifier).scan();
      expect(container.read(discoveryProvider).servers, [_server]);
      expect(container.read(discoveryProvider).scanning, isFalse);
    });

    test('shows the empty hint only when nothing was ever found', () async {
      final container = _container(FakeDiscoveryService([]));
      addTearDown(container.dispose);

      await container.read(discoveryProvider.notifier).scan();
      final state = container.read(discoveryProvider);
      expect(state.servers, isEmpty);
      expect(state.error, isNotNull);
    });

    test('a later success clears a previous error', () async {
      final fake = FakeDiscoveryService([]);
      final container = _container(fake);
      addTearDown(container.dispose);

      await container.read(discoveryProvider.notifier).scan();
      expect(container.read(discoveryProvider).error, isNotNull);

      fake.results = [_server];
      await container.read(discoveryProvider.notifier).scan();
      final state = container.read(discoveryProvider);
      expect(state.servers, [_server]);
      expect(state.error, isNull);
    });
  });

  group('DiscoveryNotifier.addManualServer', () {
    test('accepts a bare IP with default port', () async {
      final fake = FakeDiscoveryService([]);
      final container = _container(fake);
      addTearDown(container.dispose);

      final result =
          await container.read(discoveryProvider.notifier).addManualServer(
                '192.168.1.50',
              );
      expect(result?.server, _server);
      expect(result?.joinCode, isNull);
      expect(fake.verifiedHost, '192.168.1.50');
      expect(fake.verifiedPort, 4000);
      expect(container.read(discoveryProvider).servers, [_server]);
    });

    test('accepts host:port including Tailscale IPs and MagicDNS', () async {
      final fake = FakeDiscoveryService([]);
      final container = _container(fake);
      addTearDown(container.dispose);

      final tailscale =
          await container.read(discoveryProvider.notifier).addManualServer(
                '100.90.1.2:4123',
              );
      expect(tailscale?.server.host, '100.90.1.2');
      expect(tailscale?.server.port, 4123);
      expect(fake.verifiedHost, '100.90.1.2');
      expect(fake.verifiedPort, 4123);

      final magic = await container.read(discoveryProvider.notifier).addManualServer(
            'mypc.tail123.ts.net:4000',
          );
      expect(magic?.server.host, 'mypc.tail123.ts.net');
      expect(magic?.server.port, 4000);
    });

    test('parses the desktop QR URL with client and joinCode', () async {
      final fake = FakeDiscoveryService([]);
      final container = _container(fake);
      addTearDown(container.dispose);

      final result =
          await container.read(discoveryProvider.notifier).addManualServer(
                'http://192.168.1.50:4000/?client=mobile&joinCode=123456',
              );
      expect(result?.server, _server);
      expect(result?.joinCode, '123456');
      expect(fake.verifiedHost, '192.168.1.50');
      expect(fake.verifiedPort, 4000);
      expect(container.read(discoveryProvider).joinCode, '123456');
    });

    test('parses trailing slash and path segments', () async {
      final fake = FakeDiscoveryService([]);
      final container = _container(fake);
      addTearDown(container.dispose);

      final slash =
          await container.read(discoveryProvider.notifier).addManualServer(
                'http://192.168.1.50:4000/',
              );
      expect(slash?.server, _server);
      expect(slash?.joinCode, isNull);
      expect(fake.verifiedHost, '192.168.1.50');
      expect(fake.verifiedPort, 4000);

      final path =
          await container.read(discoveryProvider.notifier).addManualServer(
                'http://192.168.1.50:4050/api/health',
              );
      expect(path?.server.port, 4050);
      expect(fake.verifiedPort, 4050);
    });

    test('clears a stale QR joinCode on manual entry without one', () async {
      final fake = FakeDiscoveryService([]);
      final container = _container(fake);
      addTearDown(container.dispose);
      final notifier = container.read(discoveryProvider.notifier);

      final qr = await notifier.addQrPayload(
        'http://192.168.1.50:4000/?client=mobile&joinCode=123456',
      );
      expect(qr?.joinCode, '123456');
      expect(container.read(discoveryProvider).joinCode, '123456');

      final manual = await notifier.addManualServer('192.168.1.50');
      expect(manual?.server, _server);
      expect(manual?.joinCode, isNull);
      expect(container.read(discoveryProvider).joinCode, isNull);

      final withCode = await notifier.addManualServer(
        'http://192.168.1.50:4000/?client=mobile&joinCode=654321',
      );
      expect(withCode?.joinCode, '654321');
      expect(container.read(discoveryProvider).joinCode, '654321');
    });

    test('reports invalid input and failed verification without a server',
        () async {
      final fake = FakeDiscoveryService([]);
      final container = _container(fake);
      addTearDown(container.dispose);
      final notifier = container.read(discoveryProvider.notifier);

      expect(await notifier.addManualServer('   '), isNull);
      expect(container.read(discoveryProvider).error, isNotNull);

      fake.failVerify = true;
      expect(await notifier.addManualServer('192.168.1.50'), isNull);
      expect(container.read(discoveryProvider).servers, isEmpty);
      expect(container.read(discoveryProvider).error, contains('No Selah'));
      expect(container.read(discoveryProvider).scanning, isFalse);
    });
  });

  group('DiscoveryNotifier.addQrPayload', () {
    test('returns the verified server and its join code', () async {
      final fake = FakeDiscoveryService([]);
      final container = _container(fake);
      addTearDown(container.dispose);

      final result = await container.read(discoveryProvider.notifier).addQrPayload(
            '{"host":"192.168.1.50","port":4000,"joinCode":"654321"}',
          );
      expect(result?.server, _server);
      expect(result?.joinCode, '654321');
      expect(fake.verifiedHost, '192.168.1.50');
      expect(fake.verifiedPort, 4000);
      expect(container.read(discoveryProvider).joinCode, '654321');
    });

    test('rejects an invalid QR payload', () async {
      final fake = FakeDiscoveryService([]);
      final container = _container(fake);
      addTearDown(container.dispose);

      final result =
          await container.read(discoveryProvider.notifier).addQrPayload('garbage');
      expect(result, isNull);
      expect(container.read(discoveryProvider).error, 'Invalid QR code');
      expect(container.read(discoveryProvider).scanning, isFalse);
      expect(fake.verifiedHost, isNull);
    });
  });
}
