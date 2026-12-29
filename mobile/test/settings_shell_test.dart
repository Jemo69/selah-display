import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:lyricdisplay_mobile/app/theme.dart';
import 'package:lyricdisplay_mobile/core/models.dart';
import 'package:lyricdisplay_mobile/core/server_api.dart';
import 'package:lyricdisplay_mobile/core/socket_service.dart';
import 'package:lyricdisplay_mobile/features/settings/settings_screen.dart';
import 'package:lyricdisplay_mobile/features/shell/app_shell.dart';
import 'package:lyricdisplay_mobile/state/providers.dart';

const _connection = SavedConnection(
  serverName: 'Sanctuary',
  host: '10.0.0.5',
  port: 3001,
  token: 'jwt',
  deviceId: 'phone-1',
);

class _FixedSession extends SessionNotifier {
  _FixedSession(this.fixed);
  final SessionState fixed;
  int forgetCalls = 0;
  int reconnectCalls = 0;

  @override
  Future<SessionState> build() async => fixed;

  @override
  Future<void> forget() async => forgetCalls++;

  @override
  Future<void> reconnect() async => reconnectCalls++;
}

class _FixedStatus extends ConnectionStatusNotifier {
  _FixedStatus(this.fixed);
  final ConnectionStatus fixed;

  @override
  ConnectionStatus build() => fixed;
}

class _FakeApi extends ServerApi {
  _FakeApi({this.result, this.error})
    : super(baseUrl: 'http://localhost', token: 'test');
  final Map<String, dynamic>? result;
  final Object? error;

  @override
  Future<Map<String, dynamic>> status() async {
    if (error != null) throw error!;
    return result ?? const {};
  }
}

GoRouter _router(Widget child) => GoRouter(
  initialLocation: '/settings',
  routes: [
    GoRoute(path: '/connect', builder: (_, _) => const SizedBox()),
    ShellRoute(
      builder: (_, _, shellChild) => AppShell(child: shellChild),
      routes: [GoRoute(path: '/settings', builder: (_, _) => child)],
    ),
  ],
);

ProviderContainer _settingsContainer({
  SessionState? session,
  ConnectionStatus? status,
  ServerApi? api,
}) {
  final c = ProviderContainer(
    overrides: [
      sessionProvider.overrideWith(
        () => _FixedSession(
          session ??
              const SessionState(connection: _connection, loading: false),
        ),
      ),
      connectionStatusProvider.overrideWith(
        () => _FixedStatus(status ?? const ConnectionStatus()),
      ),
      if (api != null) serverApiProvider.overrideWithValue(api),
    ],
  );
  addTearDown(c.dispose);
  return c;
}

Widget _settingsApp(ProviderContainer c) => UncontrolledProviderScope(
  container: c,
  child: MaterialApp.router(
    theme: AppTheme.dark,
    routerConfig: _router(const SettingsScreen()),
  ),
);

void main() {
  group('SettingsScreen', () {
    testWidgets('shows Connected status and hides Reconnect when connected', (
      tester,
    ) async {
      final c = _settingsContainer(
        status: const ConnectionStatus(phase: ConnectionPhase.connected),
      );
      await tester.pumpWidget(_settingsApp(c));
      await tester.pump();

      expect(find.text('Connected'), findsOneWidget);
      expect(find.text('Sanctuary'), findsOneWidget);
      expect(find.text('Switch server'), findsOneWidget);
      expect(find.text('Test connection'), findsOneWidget);
      expect(find.text('Reconnect'), findsNothing);
      expect(find.text('Fast sync + Tailscale ready'), findsNothing);
    });

    testWidgets(
      'shows Disconnected status, error detail, and Reconnect when paired',
      (tester) async {
        final session = _FixedSession(
          const SessionState(connection: _connection, loading: false),
        );
        final c = ProviderContainer(
          overrides: [
            sessionProvider.overrideWith(() => session),
            connectionStatusProvider.overrideWith(
              () => _FixedStatus(
                const ConnectionStatus(
                  phase: ConnectionPhase.reconnecting,
                  error: 'Connection refused',
                ),
              ),
            ),
          ],
        );
        addTearDown(c.dispose);
        await tester.pumpWidget(_settingsApp(c));
        await tester.pump();

        expect(find.text('Reconnecting'), findsOneWidget);
        // Error detail appears in both the shell banner and the Settings card.
        expect(
          find.byWidgetPredicate(
            (w) =>
                w is Text &&
                w.data == 'Connection refused' &&
                w.style?.color == AppTheme.danger,
          ),
          findsOneWidget,
        );
        expect(find.text('Reconnect'), findsOneWidget);

        await tester.tap(find.text('Reconnect'));
        await tester.pump();
        expect(session.reconnectCalls, 1);
      },
    );

    testWidgets('shows Disconnected and hides Reconnect when unpaired', (
      tester,
    ) async {
      final c = _settingsContainer(
        session: const SessionState(loading: false),
        status: const ConnectionStatus(phase: ConnectionPhase.disconnected),
      );
      await tester.pumpWidget(_settingsApp(c));
      await tester.pump();

      expect(find.text('Disconnected'), findsOneWidget);
      expect(find.text('Reconnect'), findsNothing);
    });

    testWidgets('Forget pairing asks for confirmation before clearing', (
      tester,
    ) async {
      final session = _FixedSession(
        const SessionState(connection: _connection, loading: false),
      );
      final c = ProviderContainer(
        overrides: [
          sessionProvider.overrideWith(() => session),
          connectionStatusProvider.overrideWith(
            () => _FixedStatus(
              const ConnectionStatus(phase: ConnectionPhase.connected),
            ),
          ),
        ],
      );
      addTearDown(c.dispose);
      await tester.pumpWidget(_settingsApp(c));
      await tester.pump();

      await tester.tap(find.text('Forget pairing'));
      await tester.pumpAndSettle();
      expect(find.byType(AlertDialog), findsOneWidget);
      expect(session.forgetCalls, 0);

      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(session.forgetCalls, 0);
      expect(find.text('Sanctuary'), findsOneWidget);

      await tester.tap(find.text('Forget pairing'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Forget'));
      await tester.pumpAndSettle();
      expect(session.forgetCalls, 1);
    });

    testWidgets('Test connection reports server file and setlist counts', (
      tester,
    ) async {
      final c = _settingsContainer(
        status: const ConnectionStatus(phase: ConnectionPhase.connected),
        api: _FakeApi(result: const {'lyricsCount': 12, 'setlistCount': 4}),
      );
      await tester.pumpWidget(_settingsApp(c));
      await tester.pump();
      await tester.tap(find.text('Test connection'));
      await tester.pumpAndSettle();
      expect(
        find.textContaining('12 lyric lines, 4 setlist items'),
        findsOneWidget,
      );
    });

    testWidgets('Test connection shows the real error message', (tester) async {
      final c = _settingsContainer(
        status: const ConnectionStatus(phase: ConnectionPhase.connected),
        api: _FakeApi(error: ApiException('Invalid or expired token')),
      );
      await tester.pumpWidget(_settingsApp(c));
      await tester.pump();
      await tester.tap(find.text('Test connection'));
      await tester.pumpAndSettle();
      expect(find.textContaining('Invalid or expired token'), findsOneWidget);
    });

    testWidgets('Test connection reports Not paired when unpaired', (
      tester,
    ) async {
      final c = _settingsContainer(
        session: const SessionState(loading: false),
        status: const ConnectionStatus(phase: ConnectionPhase.connected),
      );
      await tester.pumpWidget(_settingsApp(c));
      await tester.pump();
      await tester.tap(find.text('Test connection'));
      await tester.pumpAndSettle();
      expect(find.text('Not paired'), findsOneWidget);
    });
  });

  group('ConnectingBanner', () {
    testWidgets('shows reconnecting message with optional error detail', (
      tester,
    ) async {
      Widget wrap(ConnectionStatus status) => MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(body: ConnectingBanner(status: status)),
      );

      await tester.pumpWidget(
        wrap(
          const ConnectionStatus(
            phase: ConnectionPhase.reconnecting,
            error: 'Connection lost',
          ),
        ),
      );
      expect(find.text('Connection lost — reconnecting…'), findsOneWidget);
      expect(find.text('Connection lost'), findsOneWidget);
      final detail = tester.widget<Text>(find.text('Connection lost'));
      expect(detail.maxLines, 1);
      expect(detail.overflow, TextOverflow.ellipsis);

      await tester.pumpWidget(
        wrap(const ConnectionStatus(phase: ConnectionPhase.reconnecting)),
      );
      expect(find.text('Connection lost — reconnecting…'), findsOneWidget);
      expect(find.text('Connection lost'), findsNothing);
    });
  });

  group('AppShell', () {
    testWidgets('shows a snackbar for lastServerNoticeProvider and clears it', (
      tester,
    ) async {
      final c = ProviderContainer(
        overrides: [
          connectionStatusProvider.overrideWith(
            () => _FixedStatus(
              const ConnectionStatus(phase: ConnectionPhase.connected),
            ),
          ),
        ],
      );
      addTearDown(c.dispose);
      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: c,
          child: MaterialApp.router(
            theme: AppTheme.dark,
            routerConfig: _router(const SizedBox()),
          ),
        ),
      );
      await tester.pumpAndSettle();

      c.read(lastServerNoticeProvider.notifier).state = 'Draft approved';
      await tester.pump();
      expect(find.text('Draft approved'), findsOneWidget);
      await tester.pumpAndSettle();
      expect(c.read(lastServerNoticeProvider), isNull);
    });
  });
}
