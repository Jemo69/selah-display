import 'package:flutter_test/flutter_test.dart';
import 'package:lyricdisplay_mobile/core/models.dart';

void main() {
  group('DiscoveredServer', () {
    test('equality is host+port based', () {
      const a = DiscoveredServer(name: 'A', host: '1.2.3.4', port: 4000);
      const b = DiscoveredServer(name: 'B', host: '1.2.3.4', port: 4000);
      const c = DiscoveredServer(name: 'C', host: '1.2.3.5', port: 4000);
      expect(a, equals(b));
      expect(a, isNot(equals(c)));
    });

    test('baseUrl builds URL', () {
      const a = DiscoveredServer(name: 'A', host: '192.168.1.50', port: 4000);
      expect(a.baseUrl, 'http://192.168.1.50:4000');
    });
  });

  group('SavedConnection', () {
    test('json round-trip', () {
      const original = SavedConnection(
        serverName: 'Sanctuary PC',
        host: '192.168.1.50',
        port: 4000,
        token: 'jwt-token',
        deviceId: 'mobile_123_abc',
      );
      final restored = SavedConnection.fromJson(original.toJson());
      expect(restored.serverName, original.serverName);
      expect(restored.host, original.host);
      expect(restored.port, original.port);
      expect(restored.token, original.token);
      expect(restored.deviceId, original.deviceId);
    });
  });

  group('ShowState.fromCurrentState', () {
    test('parses setlistSummary from periodic syncs (not just setlistFiles)', () {
      final state = ShowState.fromCurrentState({
        'lyrics': ['Amazing grace'],
        'selectedLine': 0,
        'lyricsFileName': 'Grace',
        'isOutputOn': true,
        // periodicStateSync shape: no setlistFiles, summary instead.
        'setlistSummary': [
          {'id': 's1', 'displayName': 'Song One.txt', 'fileType': 'txt'},
        ],
      });

      expect(state.setlist, hasLength(1));
      expect(state.setlist.single.displayName, 'Song One');
    });

    test('prefers setlistFiles when both shapes are present', () {
      final state = ShowState.fromCurrentState({
        'lyrics': [],
        'setlistFiles': [
          {'id': 'full', 'displayName': 'Full Song', 'fileType': 'txt'},
        ],
        'setlistSummary': [
          {'id': 'sum', 'displayName': 'Summary Song', 'fileType': 'txt'},
        ],
      });

      expect(state.setlist.single.id, 'full');
    });

    test('parses the real server ticker object and content/stream flags', () {
      final state = ShowState.fromCurrentState({
        'lyrics': ['Line 1'],
        'isOutputOn': true,
        'showState': 'LIVE',
        'streamEnabled': false,
        'contentMode': 'bible',
        'bibleVersion': 'KJV',
        'ticker': {
          'queue': [
            {'id': 't1', 'text': 'Welcome', 'targetOutput': 'output1'},
            {'id': 't2', 'text': 'Offering'},
          ],
          'activeId': 't1',
          'active': {'id': 't1', 'text': 'Welcome'},
        },
      });

      expect(state.tickerQueue.map((t) => t.text), ['Welcome', 'Offering']);
      expect(state.tickerQueue.singleWhere((t) => t.id == 't1').targetOutput,
          'output1');
      expect(state.tickerActiveId, 't1');
      expect(state.streamEnabled, isFalse);
      expect(state.contentMode, 'bible');
      expect(state.bibleVersion, 'KJV');
    });

    test('clears tickerActiveId when the server ticker activeId is null', () {
      final state = ShowState.fromCurrentState({
        'lyrics': [],
        'tickerActiveId': 'stale',
        'ticker': {'queue': [], 'activeId': null, 'active': null},
      });

      expect(state.tickerQueue, isEmpty);
      expect(state.tickerActiveId, isNull);
      expect(state.streamEnabled, isTrue);
      expect(state.contentMode, 'song');
      expect(state.bibleVersion, '');
    });

    test('still accepts legacy flat tickerQueue/tickerActiveId', () {
      final state = ShowState.fromCurrentState({
        'lyrics': [],
        'tickerQueue': [
          {'id': 'old', 'text': 'Legacy notice'},
        ],
        'tickerActiveId': 'old',
      });

      expect(state.tickerQueue.single.text, 'Legacy notice');
      expect(state.tickerActiveId, 'old');
    });

    test('tickerQueueFrom reads queue, tickerQueue and tickerItems', () {
      final queue = [
        {'id': 'a', 'text': 'A'},
      ];
      expect(ShowState.tickerQueueFrom({'queue': queue}).single.id, 'a');
      expect(ShowState.tickerQueueFrom({'tickerQueue': queue}).single.id, 'a');
      expect(ShowState.tickerQueueFrom({'tickerItems': queue}).single.id, 'a');
    });
  });

  group('SetlistItem', () {
    test('parses displayName and strips extension', () {
      final item = SetlistItem.fromJson(
          {'id': 'x1', 'displayName': 'Amazing Grace.txt'});
      expect(item.id, 'x1');
      expect(item.displayName, 'Amazing Grace');
    });

    test('falls back to name then originalName', () {
      final item = SetlistItem.fromJson({'id': 7, 'name': 'Song.lrc'});
      expect(item.displayName, 'Song');
      final alt = SetlistItem.fromJson(
          {'id': 8, 'originalName': 'Hymn.txt', 'fileType': 'txt'});
      expect(alt.displayName, 'Hymn');
      expect(alt.fileType, 'txt');
    });
  });
  group('ShowState light + schedule', () {
    test('fromCurrentState accepts the light setlist shape', () {
      final state = ShowState.fromCurrentState({
        'lyrics': ['Amazing grace'],
        'selectedLine': 0,
        'lyricsFileName': 'Grace',
        'isOutputOn': true,
        'light': true,
        'setlist': [
          {'id': 's1', 'displayName': 'Song One', 'fileType': 'txt'},
        ],
        'scheduleLoaded': true,
        'scheduleStatus': 'running',
        'scheduleName': 'Sunday',
        'fingerprint': 'abc123',
      });
      expect(state.setlist.single.displayName, 'Song One');
      expect(state.scheduleLoaded, isTrue);
      expect(state.scheduleStatus, 'running');
      expect(state.scheduleName, 'Sunday');
      expect(state.fingerprint, 'abc123');
    });

    test('applyLight merges without wiping lyrics', () {
      const base = ShowState(
        lyrics: ['line one', 'line two'],
        selectedLine: 0,
        fileName: 'Song',
        setlist: [SetlistItem(id: 's1', displayName: 'Song')],
      );
      final merged = base.applyLight({
        'selectedLine': 1,
        'showState': 'LOGO',
        'fingerprint': 'def456',
      });
      expect(merged.lyrics, hasLength(2)); // lyrics preserved
      expect(merged.selectedLine, 1);
      expect(merged.showControl, ShowControlState.logo);
      expect(merged.setlist.single.id, 's1'); // setlist preserved
      expect(merged.fingerprint, 'def456');
    });

    test('ScheduleSnapshot parses the server shape', () {
      final snap = ScheduleSnapshot.fromJson({
        'loaded': true,
        'status': 'running',
        'itemIndex': 1,
        'schedule': {
          'name': 'Sunday Service',
          'items': [
            {'name': 'Opener'},
            {'name': 'Sermon'},
          ],
        },
      });
      expect(snap.loaded, isTrue);
      expect(snap.name, 'Sunday Service');
      expect(snap.itemCount, 2);
      expect(snap.currentItemName, 'Sermon');
    });

    test('applyLight reads the real ticker object and clears activeId on null', () {
      const base = ShowState(
        lyrics: ['line one'],
        tickerActiveId: 't1',
        tickerQueue: [TickerItem(id: 't1', text: 'Welcome')],
      );
      final active = base.applyLight({
        'ticker': {
          'queue': [
            {'id': 't2', 'text': 'Offering'},
          ],
          'activeId': 't2',
          'active': {'id': 't2', 'text': 'Offering'},
        },
        'streamEnabled': false,
        'contentMode': 'freenote',
        'bibleVersion': '',
      });
      expect(active.tickerQueue.single.id, 't2');
      expect(active.tickerActiveId, 't2');
      expect(active.streamEnabled, isFalse);
      expect(active.contentMode, 'freenote');

      final cleared = active.applyLight({
        'ticker': {'queue': [], 'activeId': null, 'active': null},
      });
      expect(cleared.tickerQueue, isEmpty);
      expect(cleared.tickerActiveId, isNull);
      expect(cleared.lyrics, ['line one']);

      // Snapshots without ticker keys leave ticker state untouched.
      final untouched = cleared.copyWith(
          tickerQueue: const [TickerItem(id: 't3', text: 'Keep')],
          tickerActiveId: 't3');
      expect(untouched.applyLight({'fingerprint': 'x'}).tickerActiveId, 't3');
    });

    test('LightState.fromJson + toSyncMap round-trip keeps ticker/mode/stream', () {
      final light = LightState.fromJson({
        'lyrics': ['John 3:16'],
        'selectedLine': 0,
        'lyricsFileName': 'John 3:16',
        'isOutputOn': true,
        'showState': 'LIVE',
        'streamEnabled': false,
        'contentMode': 'bible',
        'bibleVersion': 'ESV',
        'ticker': {
          'queue': [
            {'id': 't1', 'text': 'Welcome', 'targetOutput': 'output2'},
          ],
          'activeId': 't1',
          'active': {'id': 't1', 'text': 'Welcome'},
        },
        'setlist': [],
      });
      expect(light.streamEnabled, isFalse);
      expect(light.contentMode, 'bible');
      expect(light.bibleVersion, 'ESV');
      expect(light.tickerQueue.single.text, 'Welcome');
      expect(light.tickerActiveId, 't1');
      expect(light.ticker['activeId'], 't1');

      final map = light.toSyncMap();
      expect(map['streamEnabled'], isFalse);
      expect(map['contentMode'], 'bible');
      expect(map['ticker'], isA<Map>());
      final roundTrip = LightState.fromJson(map);
      expect(roundTrip.streamEnabled, light.streamEnabled);
      expect(roundTrip.contentMode, light.contentMode);
      expect(roundTrip.bibleVersion, light.bibleVersion);
      expect(roundTrip.tickerQueue.single.id, 't1');
      expect(roundTrip.tickerActiveId, 't1');

      // REST fallback sync feeds toSyncMap() into ShowState.applyLight().
      final show = const ShowState().applyLight(map);
      expect(show.streamEnabled, isFalse);
      expect(show.contentMode, 'bible');
      expect(show.bibleVersion, 'ESV');
      expect(show.tickerQueue.single.text, 'Welcome');
      expect(show.tickerActiveId, 't1');
    });

    test('SyncResult parses changed + unchanged', () {
      final changed = SyncResult.fromJson({
        'changed': true,
        'fingerprint': 'x',
        'state': {'lyricsFileName': 'Song', 'selectedLine': 2},
      });
      expect(changed.changed, isTrue);
      expect(changed.state?.lyricsFileName, 'Song');
      final same = SyncResult.fromJson({'changed': false, 'fingerprint': 'x'});
      expect(same.changed, isFalse);
      expect(same.state, isNull);
    });
  });}
