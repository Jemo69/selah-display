import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricdisplay_mobile/app/theme.dart';
import 'package:lyricdisplay_mobile/core/models.dart';
import 'package:lyricdisplay_mobile/core/server_api.dart';
import 'package:lyricdisplay_mobile/core/socket_service.dart';
import 'package:lyricdisplay_mobile/features/control/control_screen.dart';
import 'package:lyricdisplay_mobile/state/providers.dart';

class _FixedShow extends ShowStateNotifier {
  _FixedShow(this.fixed);
  final ShowState fixed;

  @override
  ShowState build() => fixed;
}

class _FakeSocket extends SocketService {
  _FakeSocket({this.connected = true});
  final bool connected;
  final List<(String, Object?)> emitted = [];

  @override
  ConnectionStatus get status => ConnectionStatus(
        phase: connected
            ? ConnectionPhase.connected
            : ConnectionPhase.disconnected,
      );

  @override
  void emit(String event, [Object? data]) => emitted.add((event, data));
}

class _FakeApi extends ServerApi {
  _FakeApi({this.outputError, this.individualError})
      : super(baseUrl: 'http://localhost', token: 'test');

  final Object? outputError;
  final Object? individualError;
  final List<bool?> outputToggles = [];
  final List<(String, bool)> individualToggles = [];

  @override
  Future<bool> outputToggle({bool? on}) async {
    outputToggles.add(on);
    if (outputError != null) throw outputError!;
    return on ?? true;
  }

  @override
  Future<void> outputIndividual(String output, bool enabled) async {
    individualToggles.add((output, enabled));
    if (individualError != null) throw individualError!;
  }
}

ProviderContainer _container(
  ShowState state, {
  _FakeApi? api,
  _FakeSocket? socket,
}) {
  final c = ProviderContainer(
    overrides: [
      showStateProvider.overrideWith(() => _FixedShow(state)),
      socketServiceProvider.overrideWithValue(socket ?? _FakeSocket()),
      if (api != null) serverApiProvider.overrideWithValue(api),
    ],
  );
  addTearDown(c.dispose);
  return c;
}

Future<void> _pumpControl(WidgetTester tester, ProviderContainer c) async {
  // Narrow enough for the single-pane phone layout, wide enough for the
  // three individual-output switches without an overflow.
  tester.view.physicalSize = const Size(540, 900);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    UncontrolledProviderScope(
      container: c,
      child: MaterialApp(
        theme: AppTheme.dark,
        home: const ControlScreen(),
      ),
    ),
  );
  // Offline renders an indeterminate progress spinner, so pumpAndSettle
  // would never finish.
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
}

void main() {
  group('ControlScreen preview', () {
    testWidgets('shows a slide counter for the loaded song', (tester) async {
      await _pumpControl(
        tester,
        _container(const ShowState(
          lyrics: ['Line one', 'Line two', 'Line three'],
          selectedLine: 1,
        )),
      );

      expect(find.text('2 / 3'), findsOneWidget);
      expect(find.text('Line two'), findsOneWidget);
    });

    testWidgets('shows a dash counter before a line is selected', (tester) async {
      await _pumpControl(
        tester,
        _container(const ShowState(lyrics: ['Line one', 'Line two', 'Line three'])),
      );

      expect(find.text('— / 3'), findsOneWidget);
    });

    testWidgets('shows a hint when no lyrics are loaded', (tester) async {
      await _pumpControl(tester, _container(const ShowState()));

      expect(find.text('Pick a song from Setlist or Bible'), findsOneWidget);
      expect(find.textContaining(' / '), findsNothing);
    });
  });

  group('ControlScreen blackout', () {
    testWidgets('uses REST and shows a snackbar when outputToggle fails',
        (tester) async {
      final api = _FakeApi(outputError: ApiException('Server offline'));
      final socket = _FakeSocket();
      await _pumpControl(
        tester,
        _container(
          const ShowState(isOutputOn: true, showControl: ShowControlState.live),
          api: api,
          socket: socket,
        ),
      );

      await tester.tap(find.text('BLACKOUT'));
      await tester.pumpAndSettle();

      expect(api.outputToggles, [false]);
      expect(socket.emitted, isEmpty);
      expect(find.textContaining('Blackout failed: Server offline'),
          findsOneWidget);
    });

    testWidgets('shows a snackbar when unpaired', (tester) async {
      final socket = _FakeSocket();
      await _pumpControl(
        tester,
        _container(
          const ShowState(isOutputOn: true, showControl: ShowControlState.live),
          socket: socket,
        ),
      );

      await tester.tap(find.text('BLACKOUT'));
      await tester.pumpAndSettle();

      expect(socket.emitted, isEmpty);
      expect(find.textContaining('not paired'), findsOneWidget);
    });
  });

  group('ControlScreen jump sheet', () {
    testWidgets('opens and closes without leaking a ScrollController',
        (tester) async {
      await _pumpControl(
        tester,
        _container(const ShowState(
          lyrics: ['Line one', 'Line two', 'Line three'],
          selectedLine: 0,
        )),
      );

      await tester.tap(find.text('JUMP'));
      await tester.pumpAndSettle();

      expect(find.text('Jump to line'), findsOneWidget);
      expect(find.text('Line three'), findsWidgets);

      await tester.tap(find.text('0').last);
      await tester.pumpAndSettle();

      expect(find.text('Jump to line'), findsNothing);
      expect(tester.takeException(), isNull);
    });
  });

  group('ControlScreen connection feedback', () {
    testWidgets('offline banner describes the HTTP retry', (tester) async {
      await _pumpControl(
        tester,
        _container(
          const ShowState(isOutputOn: true),
          socket: _FakeSocket(connected: false),
        ),
      );

      expect(
        find.text('Socket disconnected — controls will retry over HTTP'),
        findsOneWidget,
      );
    });

    testWidgets('individual output switches include Stream and use REST',
        (tester) async {
      final api = _FakeApi();
      final socket = _FakeSocket(connected: false);
      await _pumpControl(
        tester,
        _container(
          const ShowState(isOutputOn: true, streamEnabled: true),
          api: api,
          socket: socket,
        ),
      );

      expect(find.text('Output 1'), findsOneWidget);
      expect(find.text('Output 2'), findsOneWidget);
      expect(find.text('Stream'), findsOneWidget);
      expect(find.text('Stage'), findsOneWidget);

      await tester.tap(find.byType(Switch).at(2)); // Stream
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      expect(api.individualToggles, [('stream', false)]);
      expect(socket.emitted, isEmpty);
    });

    testWidgets('individual output errors surface via snackbar',
        (tester) async {
      final api = _FakeApi(individualError: ApiException('Denied'));
      await _pumpControl(
        tester,
        _container(const ShowState(isOutputOn: true), api: api),
      );

      await tester.tap(find.byType(Switch).first);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      expect(api.individualToggles, [('output1', false)]);
      expect(find.text('Output toggle failed: Denied'), findsOneWidget);
    });

    testWidgets('individual output switch warns when unpaired', (tester) async {
      final socket = _FakeSocket(connected: false);
      await _pumpControl(
        tester,
        _container(const ShowState(isOutputOn: true), socket: socket),
      );

      await tester.tap(find.byType(Switch).first);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      expect(socket.emitted, isEmpty);
      expect(find.text('Not paired to a server'), findsOneWidget);
    });
  });
}
