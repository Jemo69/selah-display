import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricdisplay_mobile/app/theme.dart';
import 'package:lyricdisplay_mobile/core/models.dart';
import 'package:lyricdisplay_mobile/core/server_api.dart';
import 'package:lyricdisplay_mobile/features/bible/bible_screen.dart';
import 'package:lyricdisplay_mobile/state/providers.dart';

class _FakeApi extends ServerApi {
  _FakeApi({
    this.bibles = const [],
    this.activeBible,
    this.failFirstList = false,
    this.searchResponse = const BibleSearchResponse(results: []),
  }) : super(baseUrl: 'http://localhost:4000', token: 'test-token');

  final List<BibleInfo> bibles;
  final BibleInfo? activeBible;
  final bool failFirstList;
  final BibleSearchResponse searchResponse;

  final List<String> referenceCalls = [];
  int _listCalls = 0;

  @override
  Future<BibleListResponse> bibleList() async {
    _listCalls++;
    if (failFirstList && _listCalls == 1) {
      throw ApiException('Could not reach the server');
    }
    return BibleListResponse(
      bibles: bibles,
      activeBibleId: activeBible?.id,
      activeBible: activeBible,
    );
  }

  @override
  Future<void> bibleReference(String reference) async {
    referenceCalls.add(reference);
  }

  @override
  Future<BibleSearchResponse> bibleSearchFull(String query,
      {int limit = 20, bool searchAll = false, bool experimental = true}) async {
    return searchResponse;
  }
}

Widget _wrap({_FakeApi? api}) {
  final container = ProviderContainer(
    overrides: [
      serverApiProvider.overrideWithValue(api),
    ],
  );
  addTearDown(container.dispose);
  return UncontrolledProviderScope(
    container: container,
    child: MaterialApp(
      theme: AppTheme.dark,
      home: const BibleScreen(),
    ),
  );
}

Chip _chip(WidgetTester tester, String name) {
  return tester.widget<Chip>(
    find.byWidgetPredicate((w) =>
        w is Chip && w.label is Text && (w.label as Text).data == name),
  );
}

void main() {
  group('BibleScreen', () {
    testWidgets('unpaired LOAD reports Not paired to a server, not Loaded',
        (tester) async {
      await tester.pumpWidget(_wrap());
      await tester.pumpAndSettle();

      await tester.enterText(find.byType(TextField).first, 'John 3:16');
      await tester.tap(find.text('LOAD'));
      await tester.pumpAndSettle();

      expect(
        find.descendant(
          of: find.byType(SnackBar),
          matching: find.text('Not paired to a server'),
        ),
        findsOneWidget,
      );
      expect(find.textContaining('Loaded'), findsNothing);
    });

    testWidgets('empty state shows import guidance when no Bibles exist',
        (tester) async {
      await tester.pumpWidget(_wrap(api: _FakeApi()));
      await tester.pumpAndSettle();

      expect(find.textContaining('No Bible translations loaded'),
          findsOneWidget);
      expect(find.textContaining('User Preferences > Bible'), findsOneWidget);
      expect(find.textContaining('Switch active translation'), findsNothing);
      expect(find.byType(Chip), findsNothing);
      expect(find.byType(RefreshIndicator), findsOneWidget);
    });

    testWidgets('multiple Bibles render as read-only badges with active highlighted',
        (tester) async {
      const esv = BibleInfo(id: 'esv', name: 'ESV');
      final api = _FakeApi(
        bibles: const [
          BibleInfo(id: 'kjv', name: 'KJV'),
          esv,
          BibleInfo(id: 'niv', name: 'NIV'),
        ],
        activeBible: esv,
      );
      await tester.pumpWidget(_wrap(api: api));
      await tester.pumpAndSettle();

      expect(find.byType(ChoiceChip), findsNothing);
      expect(find.text('Switch active translation on desktop'), findsOneWidget);
      expect(find.byType(Chip), findsNWidgets(3));
      for (final name in ['KJV', 'ESV', 'NIV']) {
        final chip = _chip(tester, name);
        expect(chip.onDeleted, isNull, reason: '$name chip must not be deletable');
        final ink = tester.widget<InkWell>(
          find.descendant(
            of: find.byWidgetPredicate((w) =>
                w is Chip && w.label is Text && (w.label as Text).data == name),
            matching: find.byType(InkWell),
          ),
        );
        expect(ink.onTap, isNull, reason: '$name chip must not be tappable');
        expect(ink.onLongPress, isNull,
            reason: '$name chip must not be long-pressable');
      }
      expect(_chip(tester, 'ESV').backgroundColor, AppTheme.accentDim);
      expect(_chip(tester, 'KJV').backgroundColor, AppTheme.surfaceAlt);
      expect(_chip(tester, 'NIV').backgroundColor, AppTheme.surfaceAlt);

      // Tapping a badge does not change the active translation.
      await tester.tap(find.byWidgetPredicate((w) =>
          w is Chip && w.label is Text && (w.label as Text).data == 'KJV'));
      await tester.pumpAndSettle();
      expect(_chip(tester, 'ESV').backgroundColor, AppTheme.accentDim);
      expect(api.referenceCalls, isEmpty);
    });

    testWidgets('search shows Not paired when unpaired', (tester) async {
      await tester.pumpWidget(_wrap());
      await tester.pumpAndSettle();

      await tester.enterText(
          find.byWidgetPredicate((w) =>
              w is TextField &&
              w.decoration?.hintText == 'Search verses — try a whole sentence'),
          'for God so loved');
      await tester.tap(find.byIcon(Icons.search));
      await tester.pumpAndSettle();

      expect(
        find.descendant(
          of: find.byType(SnackBar),
          matching: find.text('Not paired'),
        ),
        findsOneWidget,
      );
    });

    testWidgets('list failure surfaces inline and refresh recovers',
        (tester) async {
      final api = _FakeApi(
        failFirstList: true,
        bibles: const [BibleInfo(id: 'kjv', name: 'KJV')],
      );
      await tester.pumpWidget(_wrap(api: api));
      await tester.pumpAndSettle();

      expect(find.text('Could not reach the server'), findsOneWidget);
      expect(find.textContaining('No Bible translations loaded'), findsNothing);

      await tester.tap(find.byIcon(Icons.refresh));
      await tester.pumpAndSettle();

      expect(find.text('Could not reach the server'), findsNothing);
      expect(find.byType(Chip), findsOneWidget);
      expect(_chip(tester, 'KJV').backgroundColor, AppTheme.accentDim);
    });

    testWidgets('search spinner is independent of LOAD', (tester) async {
      final completer = Completer<BibleSearchResponse>();
      await tester.pumpWidget(_wrap(api: _GatedSearchApi(gate: completer.future)));
      await tester.pumpAndSettle();

      await tester.enterText(
          find.byWidgetPredicate((w) =>
              w is TextField &&
              w.decoration?.hintText == 'Search verses — try a whole sentence'),
          'love');
      await tester.tap(find.byIcon(Icons.search));
      await tester.pump();

      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      expect(find.text('LOAD'), findsOneWidget);
      expect(tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
          isNull);

      completer.complete(const BibleSearchResponse(results: []));
      await tester.pumpAndSettle();
      expect(find.byType(CircularProgressIndicator), findsNothing);
    });

    testWidgets('LOAD spinner is independent of search', (tester) async {
      final gate = Completer<void>();
      final api = _GatedReferenceApi(gate: gate.future);
      await tester.pumpWidget(_wrap(api: api));
      await tester.pumpAndSettle();

      await tester.enterText(find.byType(TextField).first, 'John 3:16');
      await tester.tap(find.text('LOAD'));
      await tester.pump();

      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      expect(find.text('LOAD'), findsNothing);
      expect(find.byIcon(Icons.search), findsOneWidget);

      gate.complete();
      await tester.pumpAndSettle();
      expect(find.text('Loaded John 3:16'), findsOneWidget);
    });

    testWidgets('result without a reference does not send verse text',
        (tester) async {
      final api = _FakeApi(
        searchResponse: const BibleSearchResponse(
          results: [
            BibleResult(
              reference: '',
              text: 'For God so loved the world that he gave his only Son',
            ),
          ],
        ),
      );
      await tester.pumpWidget(_wrap(api: api));
      await tester.pumpAndSettle();

      await tester.enterText(
          find.byWidgetPredicate((w) =>
              w is TextField &&
              w.decoration?.hintText == 'Search verses — try a whole sentence'),
          'for God so loved');
      await tester.tap(find.byIcon(Icons.search));
      await tester.pumpAndSettle();

      expect(find.text('Result'), findsOneWidget);
      await tester.tap(find.text('Result'));
      await tester.pumpAndSettle();

      expect(
        find.descendant(
          of: find.byType(SnackBar),
          matching: find.text('Verse has no reference to load'),
        ),
        findsOneWidget,
      );
      expect(api.referenceCalls, isEmpty);
    });

    testWidgets('tapping a result with a reference loads that reference',
        (tester) async {
      final api = _FakeApi(
        searchResponse: const BibleSearchResponse(
          results: [
            BibleResult(reference: 'John 3:16', text: 'For God so loved...'),
          ],
        ),
      );
      await tester.pumpWidget(_wrap(api: api));
      await tester.pumpAndSettle();

      await tester.enterText(
          find.byWidgetPredicate((w) =>
              w is TextField &&
              w.decoration?.hintText == 'Search verses — try a whole sentence'),
          'for God so loved');
      await tester.tap(find.byIcon(Icons.search));
      await tester.pumpAndSettle();

      await tester.tap(find.text('John 3:16').last);
      await tester.pumpAndSettle();

      expect(api.referenceCalls, ['John 3:16']);
      expect(find.text('Loaded John 3:16'), findsOneWidget);
    });
  });
}

class _GatedSearchApi extends _FakeApi {
  _GatedSearchApi({required Future<void> gate}) : _gate = gate;

  final Future<void> _gate;

  @override
  Future<BibleSearchResponse> bibleSearchFull(String query,
      {int limit = 20, bool searchAll = false, bool experimental = true}) async {
    await _gate;
    return const BibleSearchResponse(results: []);
  }
}

class _GatedReferenceApi extends _FakeApi {
  _GatedReferenceApi({required Future<void> gate}) : _gate = gate;

  final Future<void> _gate;

  @override
  Future<void> bibleReference(String reference) async {
    referenceCalls.add(reference);
    await _gate;
  }
}
