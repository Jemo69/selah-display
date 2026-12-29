import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricdisplay_mobile/app/theme.dart';
import 'package:lyricdisplay_mobile/core/models.dart';
import 'package:lyricdisplay_mobile/features/schedule/schedule_screen.dart';
import 'package:lyricdisplay_mobile/state/providers.dart';

class _FixedSchedule extends ScheduleNotifier {
  _FixedSchedule(this.fixed);
  final ScheduleSnapshot fixed;

  @override
  ScheduleSnapshot build() => fixed;
}

class _FixedShow extends ShowStateNotifier {
  _FixedShow(this.fixed);
  final ShowState fixed;

  @override
  ShowState build() => fixed;
}

Widget _wrap(ProviderContainer c) => UncontrolledProviderScope(
  container: c,
  child: MaterialApp(theme: AppTheme.dark, home: const ScheduleScreen()),
);

ProviderContainer _container({ScheduleSnapshot? schedule, ShowState? show}) {
  final c = ProviderContainer(
    overrides: [
      if (schedule != null)
        scheduleProvider.overrideWith(() => _FixedSchedule(schedule)),
      showStateProvider.overrideWith(
        () => _FixedShow(show ?? const ShowState()),
      ),
      // Offline: no pairing, so refresh() short-circuits to 'Not paired'
      // and the empty state renders deterministically.
    ],
  );
  addTearDown(c.dispose);
  return c;
}

void main() {
  group('schedule countdown formatting', () {
    test('formatRemaining clamps negatives and renders hours', () {
      expect(formatRemaining(-5000), '00:00');
      expect(formatRemaining(0), '00:00');
      expect(formatRemaining(125000), '02:05');
      expect(formatRemaining(65 * 60 * 1000), '01:05:00');
    });
  });

  group('ScheduleScreen', () {
    testWidgets('unpaired shows the load error, not a silent empty', (
      tester,
    ) async {
      await tester.pumpWidget(_wrap(_container()));
      await tester.pump();
      expect(find.text('Schedule'), findsOneWidget);
      // No pairing -> refresh() reports 'Not paired' inline.
      expect(
        find.textContaining('Could not load the schedule'),
        findsOneWidget,
      );
    });

    testWidgets('tapping Refresh when unpaired surfaces an error', (
      tester,
    ) async {
      await tester.pumpWidget(_wrap(_container()));
      await tester.pumpAndSettle();
      expect(
        find.textContaining('Could not load the schedule'),
        findsOneWidget,
      );
      // Clear the warm-load snackbar so the tap below is the sole source.
      ScaffoldMessenger.of(
        tester.element(find.byType(ScheduleScreen)),
      ).clearSnackBars();
      await tester.pumpAndSettle();
      expect(find.text('Not paired'), findsNothing);

      await tester.tap(find.byTooltip('Refresh'));
      await tester.pumpAndSettle();
      expect(find.text('Not paired'), findsOneWidget);
      expect(
        find.textContaining('Could not load the schedule'),
        findsOneWidget,
      );
    });

    testWidgets(
      'running countdown derives from endEpochMs without socket ticks',
      (tester) async {
        var now = DateTime.utc(2026, 1, 1, 12);
        final previousClock = countdownNow;
        countdownNow = () => now;
        addTearDown(() => countdownNow = previousClock);

        final snap = ScheduleSnapshot(
          loaded: true,
          status: 'running',
          name: 'Sunday Service',
          itemIndex: 0,
          itemCount: 1,
          currentItemName: 'Sermon',
          remainingMs: 999000, // stale snapshot value
          endEpochMs: now.millisecondsSinceEpoch + 125000,
        );
        await tester.pumpWidget(_wrap(_container(schedule: snap)));
        await tester.pump();
        expect(find.text('02:05'), findsOneWidget);

        now = now.add(const Duration(seconds: 2));
        await tester.pump(const Duration(seconds: 1));
        expect(find.text('02:03'), findsOneWidget);

        // Dispose the screen so the 1-second ticker is cancelled.
        await tester.pumpWidget(const SizedBox.shrink());
      },
    );

    testWidgets('running schedule shows name, status, and controls', (
      tester,
    ) async {
      const snap = ScheduleSnapshot(
        loaded: true,
        status: 'running',
        name: 'Sunday Service',
        itemIndex: 1,
        itemCount: 3,
        currentItemName: 'Sermon',
      );
      await tester.pumpWidget(_wrap(_container(schedule: snap)));
      await tester.pump();
      expect(find.text('Sunday Service'), findsOneWidget);
      expect(find.text('RUNNING'), findsOneWidget);
      expect(find.text('Start'), findsOneWidget);
      expect(find.text('Pause'), findsOneWidget);
      expect(find.text('Stop'), findsOneWidget);
      await tester.pumpWidget(const SizedBox.shrink());
    });

    testWidgets('full run-sheet renders with durations and active highlight', (
      tester,
    ) async {
      const snap = ScheduleSnapshot(
        loaded: true,
        status: 'idle',
        name: 'Sunday Service',
        itemIndex: 1,
        itemCount: 3,
        currentItemName: 'Sermon',
        raw: {
          'schedule': {
            'name': 'Sunday Service',
            'items': [
              {'name': 'Prelude', 'minutes': 10},
              {'name': 'Sermon', 'durationMinutes': 65},
              {'name': 'Benediction', 'durationMs': 300000},
            ],
          },
        },
      );
      await tester.pumpWidget(_wrap(_container(schedule: snap)));
      await tester.pump();
      expect(find.text('Prelude'), findsOneWidget);
      expect(find.text('Sermon'), findsOneWidget);
      expect(find.text('Benediction'), findsOneWidget);
      expect(find.text('10:00'), findsOneWidget);
      expect(find.text('01:05:00'), findsOneWidget);
      expect(find.text('05:00'), findsOneWidget);
      expect(find.text('ITEM 2 OF 3'), findsOneWidget);

      final activeCard = find.ancestor(
        of: find.widgetWithText(ListTile, 'Sermon'),
        matching: find.byType(Card),
      );
      final inactiveCard = find.ancestor(
        of: find.widgetWithText(ListTile, 'Prelude'),
        matching: find.byType(Card),
      );
      expect(tester.widget<Card>(activeCard).color, isNot(AppTheme.surface));
      expect(tester.widget<Card>(inactiveCard).color, AppTheme.surface);
    });

    testWidgets('scrolls on a short phone screen', (tester) async {
      tester.view.physicalSize = const Size(360, 640);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });
      const snap = ScheduleSnapshot(
        loaded: true,
        status: 'idle',
        name: 'Long Night',
        itemIndex: 0,
        itemCount: 3,
        currentItemName: 'Opener',
      );
      await tester.pumpWidget(_wrap(_container(schedule: snap)));
      await tester.pump();
      expect(tester.takeException(), isNull);
    });
  });
}
