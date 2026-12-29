import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lyricdisplay_mobile/app/theme.dart';
import 'package:lyricdisplay_mobile/core/models.dart';
import 'package:lyricdisplay_mobile/core/server_api.dart';
import 'package:lyricdisplay_mobile/features/setlist/setlist_screen.dart';
import 'package:lyricdisplay_mobile/state/providers.dart';

class _FixedShow extends ShowStateNotifier {
  _FixedShow(this.fixed);
  final ShowState fixed;

  @override
  ShowState build() => fixed;
}

class _FakeApi extends ServerApi {
  _FakeApi({
    this.items = const [],
    this.searchResult,
    this.setlistError,
    this.loadError,
    this.removeError,
  }) : super(baseUrl: 'http://localhost', token: 'test-token');

  List<SetlistItem> items;
  SetlistSearchResult? searchResult;
  Object? setlistError;
  Object? loadError;
  Object? removeError;

  final List<String> loadedIds = [];
  final List<String> removedIds = [];
  final List<String> addedNames = [];
  final List<List<String>> reorders = [];
  int setlistCalls = 0;

  @override
  Future<List<SetlistItem>> setlist() async {
    setlistCalls++;
    if (setlistError != null) throw setlistError!;
    return items;
  }

  @override
  Future<void> setlistLoad(String fileId) async {
    if (loadError != null) throw loadError!;
    loadedIds.add(fileId);
  }

  @override
  Future<SetlistSearchResult> setlistSearch(String query,
          {bool experimental = true, int limit = 20}) async =>
      searchResult ?? const SetlistSearchResult(results: []);

  @override
  Future<void> setlistRemove(String fileId) async {
    if (removeError != null) throw removeError!;
    removedIds.add(fileId);
  }

  @override
  Future<void> setlistAddText(String name, String content) async {
    addedNames.add(name);
  }

  @override
  Future<void> setlistReorder(List<String> orderedIds) async {
    reorders.add(orderedIds);
  }
}

ProviderContainer _container({ShowState? show, ServerApi? api}) {
  final c = ProviderContainer(
    overrides: [
      showStateProvider.overrideWith(() => _FixedShow(show ?? const ShowState())),
      serverApiProvider.overrideWithValue(api),
    ],
  );
  addTearDown(c.dispose);
  return c;
}

Widget _wrap(ProviderContainer c, Widget home) => UncontrolledProviderScope(
      container: c,
      child: MaterialApp(theme: AppTheme.dark, home: home),
    );

const _grace = SetlistItem(id: 'g1', displayName: 'Amazing Grace.txt');
const _hymn = SetlistItem(id: 'h1', displayName: 'Great Is Thy Faithfulness');

void main() {
  group('SetlistScreen', () {
    testWidgets('shows the empty state when the setlist is empty',
        (tester) async {
      await tester.pumpWidget(_wrap(_container(), const SetlistScreen()));
      await tester.pump();

      expect(find.text('Setlist'), findsOneWidget);
      expect(find.textContaining('Setlist is empty.'), findsOneWidget);
      expect(find.byIcon(Icons.refresh), findsOneWidget);
      expect(find.byType(RefreshIndicator), findsOneWidget);
    });

    testWidgets('renders items and strips .txt from display names',
        (tester) async {
      final c = _container(
        show: const ShowState(setlist: [_grace, _hymn]),
        api: _FakeApi(),
      );
      await tester.pumpWidget(_wrap(c, const SetlistScreen()));
      await tester.pump();

      expect(find.text('Amazing Grace'), findsOneWidget);
      expect(find.text('Amazing Grace.txt'), findsNothing);
      expect(find.text('Great Is Thy Faithfulness'), findsOneWidget);
      expect(find.text('1'), findsOneWidget);
      expect(find.text('2'), findsOneWidget);
    });

    testWidgets('clear button appears on text and search results, and resets',
        (tester) async {
      final api = _FakeApi(
        searchResult: const SetlistSearchResult(
          results: [SetlistSearchHit(item: _grace, score: 1)],
          experimental: true,
          totalSetlist: 2,
        ),
      );
      final c = _container(
        show: const ShowState(setlist: [_grace, _hymn]),
        api: api,
      );
      await tester.pumpWidget(_wrap(c, const SetlistScreen()));
      await tester.pump();

      // Idle: search/arrow icon, no clear button.
      expect(find.byIcon(Icons.arrow_forward), findsOneWidget);
      expect(find.byIcon(Icons.clear), findsNothing);

      await tester.enterText(find.byType(TextField).first, 'grace');
      await tester.pump();
      expect(find.byIcon(Icons.clear), findsOneWidget);
      expect(find.byIcon(Icons.arrow_forward), findsNothing);

      await tester.testTextInput.receiveAction(TextInputAction.search);
      await tester.pumpAndSettle();

      // Search results shown: clear button stays available alongside count.
      expect(find.byIcon(Icons.clear), findsOneWidget);
      expect(find.text('1 of 2 songs'), findsOneWidget);
      expect(find.text('Amazing Grace'), findsOneWidget);
      expect(find.text('Great Is Thy Faithfulness'), findsNothing);

      await tester.tap(find.byIcon(Icons.clear));
      await tester.pumpAndSettle();

      expect(find.byType(TextField).first, findsOneWidget);
      expect((tester.widget<TextField>(find.byType(TextField).first).controller!)
          .text, isEmpty);
      expect(find.byIcon(Icons.arrow_forward), findsOneWidget);
      expect(find.text('Great Is Thy Faithfulness'), findsOneWidget);
      expect(find.text('1 of 2 songs'), findsNothing);
    });

    testWidgets('refresh button fetches setlist and updates show state',
        (tester) async {
      final api = _FakeApi(items: const [_grace, _hymn]);
      final c = _container(api: api);
      await tester.pumpWidget(_wrap(c, const SetlistScreen()));
      await tester.pump();

      expect(find.textContaining('Setlist is empty.'), findsOneWidget);
      await tester.tap(find.byIcon(Icons.refresh));
      await tester.pumpAndSettle();

      expect(api.setlistCalls, 1);
      expect(c.read(showStateProvider).setlist, const [_grace, _hymn]);
      expect(find.text('Amazing Grace'), findsOneWidget);
      expect(find.text('Great Is Thy Faithfulness'), findsOneWidget);
    });

    testWidgets('refresh failure surfaces a snackbar', (tester) async {
      final api = _FakeApi(setlistError: ApiException('Server unreachable'));
      await tester.pumpWidget(_wrap(_container(api: api), const SetlistScreen()));
      await tester.pump();

      await tester.tap(find.byIcon(Icons.refresh));
      await tester.pumpAndSettle();

      expect(find.text('Server unreachable'), findsOneWidget);
    });

    testWidgets('failed delete keeps the item and never dismisses it',
        (tester) async {
      final api = _FakeApi(removeError: ApiException('Delete denied'));
      final c = _container(
        show: const ShowState(setlist: [_grace, _hymn]),
        api: api,
      );
      await tester.pumpWidget(_wrap(c, const SetlistScreen()));
      await tester.pump();

      final dismissible = find.byType(Dismissible).first;
      await tester.drag(dismissible, const Offset(-500, 0));
      await tester.pumpAndSettle();
      expect(find.text('Remove song?'), findsOneWidget);
      await tester.tap(find.text('Remove'));
      await tester.pumpAndSettle();

      expect(find.text('Delete denied'), findsOneWidget);
      expect(c.read(showStateProvider).setlist, const [_grace, _hymn]);
      expect(find.text('Amazing Grace'), findsOneWidget);
      expect(api.removedIds, isEmpty);
      expect(tester.takeException(), isNull);
    });

    testWidgets('add dialog strips .txt before passing the title to the API',
        (tester) async {
      final api = _FakeApi();
      await tester.pumpWidget(
          _wrap(_container(api: api), const SetlistScreen()));
      await tester.pump();

      await tester.tap(find.byIcon(Icons.add));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).at(1), 'Amazing Grace.TXT');
      await tester.enterText(find.byType(TextField).at(2), 'Amazing grace');
      await tester.tap(find.text('Add'));
      await tester.pumpAndSettle();

      expect(api.addedNames, ['Amazing Grace']);
    });
  });

  group('SetlistSidebar', () {
    testWidgets('shows a snackbar when unpaired instead of failing silently',
        (tester) async {
      final c = _container(
        show: const ShowState(setlist: [_grace]),
        api: null,
      );
      await tester.pumpWidget(_wrap(c, const SetlistSidebar()));
      await tester.pump();

      expect(find.text('Amazing Grace'), findsOneWidget);
      await tester.tap(find.text('Amazing Grace'));
      await tester.pumpAndSettle();

      expect(find.text('Not paired to a server'), findsOneWidget);
    });

    testWidgets('shows a snackbar when loading a song fails',
        (tester) async {
      final api = _FakeApi(loadError: ApiException('Pairing expired'));
      await tester.pumpWidget(_wrap(
        _container(show: const ShowState(setlist: [_grace]), api: api),
        const SetlistSidebar(),
      ));
      await tester.pump();

      await tester.tap(find.text('Amazing Grace'));
      await tester.pumpAndSettle();

      expect(find.text('Pairing expired'), findsOneWidget);
      expect(api.loadedIds, isEmpty);
    });

    testWidgets('shows a snackbar on generic load errors', (tester) async {
      final api = _FakeApi(loadError: StateError('socket closed'));
      await tester.pumpWidget(_wrap(
        _container(show: const ShowState(setlist: [_grace]), api: api),
        const SetlistSidebar(),
      ));
      await tester.pump();

      await tester.tap(find.text('Amazing Grace'));
      await tester.pumpAndSettle();

      expect(find.text('Could not reach the server'), findsOneWidget);
    });
  });
}
