import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:lyricdisplay_mobile/core/server_api.dart';

void main() {
  const baseUrl = 'http://192.168.1.50:4000';
  const token = 'jwt-old';

  http.Response jsonResponse(Object body, [int status = 200]) =>
      http.Response(jsonEncode(body), status,
          headers: {'Content-Type': 'application/json'});

  group('ServerApi commands', () {
    test('lyricsNext returns selectedLine from the server', () async {
      final client = MockClient((request) async {
        expect(request.method, 'POST');
        expect(request.url.toString(), '$baseUrl/api/v1/lyrics/next');
        expect(request.headers['Authorization'], 'Bearer $token');
        return jsonResponse({'success': true, 'selectedLine': 4});
      });
      final api =
          ServerApi(baseUrl: baseUrl, token: token, client: client);
      addTearDown(api.dispose);

      expect(await api.lyricsNext(), 4);
    });

    test('outputIndividual posts the output key and enabled flag', () async {
      final client = MockClient((request) async {
        expect(request.method, 'POST');
        expect(request.url.toString(), '$baseUrl/api/v1/output/individual');
        expect(jsonDecode(request.body),
            {'output': 'stream', 'enabled': false});
        return jsonResponse({'success': true});
      });
      final api =
          ServerApi(baseUrl: baseUrl, token: token, client: client);
      addTearDown(api.dispose);

      await api.outputIndividual('stream', false);
    });

    test('bibleSelect posts the chosen bible id', () async {
      final client = MockClient((request) async {
        expect(request.method, 'POST');
        expect(request.url.toString(), '$baseUrl/api/v1/bible/select');
        expect(jsonDecode(request.body), {'bibleId': 'kjv'});
        return jsonResponse({'success': true});
      });
      final api =
          ServerApi(baseUrl: baseUrl, token: token, client: client);
      addTearDown(api.dispose);

      await api.bibleSelect('kjv');
    });

    test('bibleReference sends optional text and bible only when supplied',
        () async {
      final bodies = <Map<String, dynamic>>[];
      final client = MockClient((request) async {
        expect(request.url.toString(), '$baseUrl/api/v1/bible/reference');
        bodies.add(jsonDecode(request.body) as Map<String, dynamic>);
        return jsonResponse({'success': true});
      });
      final api =
          ServerApi(baseUrl: baseUrl, token: token, client: client);
      addTearDown(api.dispose);

      await api.bibleReference('John 3:16');
      await api.bibleReference('John 3:16', text: 'For God so loved...', bible: 'KJV');
      expect(bodies, [
        {'reference': 'John 3:16'},
        {
          'reference': 'John 3:16',
          'text': 'For God so loved...',
          'bible': 'KJV',
        },
      ]);
    });

    test('setlistClear posts to /setlist/clear', () async {
      final client = MockClient((request) async {
        expect(request.method, 'POST');
        expect(request.url.toString(), '$baseUrl/api/v1/setlist/clear');
        return jsonResponse({'success': true, 'totalCount': 0});
      });
      final api =
          ServerApi(baseUrl: baseUrl, token: token, client: client);
      addTearDown(api.dispose);

      await api.setlistClear();
    });

    test('setlistAddText does not double-append .txt or .lrc', () async {
      final names = <String>[];
      final client = MockClient((request) async {
        expect(request.url.toString(), '$baseUrl/api/v1/setlist/add');
        names.add(jsonDecode(request.body)['name'] as String);
        return jsonResponse({'success': true});
      });
      final api =
          ServerApi(baseUrl: baseUrl, token: token, client: client);
      addTearDown(api.dispose);

      await api.setlistAddText('Amazing Grace', 'line 1');
      await api.setlistAddText('Amazing Grace.txt', 'line 1');
      await api.setlistAddText('Amazing Grace.TXT', 'line 1');
      await api.setlistAddText('Amazing Grace.lrc', 'line 1');
      expect(names, [
        'Amazing Grace.txt',
        'Amazing Grace.txt',
        'Amazing Grace.TXT',
        'Amazing Grace.lrc',
      ]);
    });

    test('bibleSearchFull skips the redundant bible catalog', () async {
      final client = MockClient((request) async {
        expect(request.method, 'GET');
        expect(request.url.path, '/api/v1/bible/search');
        expect(request.url.queryParameters['q'], 'John 3:16');
        expect(request.url.queryParameters['includeBibles'], 'false');
        return jsonResponse({
          'success': true,
          'results': [
            {
              'bibleId': 'esv',
              'bibleName': 'ESV',
              'book': 'John',
              'chapter': 3,
              'verse': 16,
              'text': 'For God so loved the world',
              'reference': 'John 3:16',
            },
          ],
          'activeBible': {'id': 'esv', 'name': 'ESV'},
          'experimental': true,
        });
      });
      final api =
          ServerApi(baseUrl: baseUrl, token: token, client: client);
      addTearDown(api.dispose);

      final res = await api.bibleSearchFull('John 3:16');
      expect(res.results.single.reference, 'John 3:16');
      expect(res.activeBibleName, 'ESV');
      expect(res.experimental, isTrue);
    });

    test('lightState parses the real server light payload', () async {
      final client = MockClient((request) async {
        expect(request.url.toString(), '$baseUrl/api/v1/state/light');
        return jsonResponse({
          'success': true,
          'lyrics': ['Amazing grace'],
          'selectedLine': 0,
          'lyricsFileName': 'Amazing Grace',
          'isOutputOn': true,
          'showState': 'LIVE',
          'streamEnabled': false,
          'contentMode': 'bible',
          'bibleVersion': 'ESV',
          'ticker': {
            'queue': [
              {'id': 't1', 'text': 'Welcome'},
            ],
            'activeId': 't1',
            'active': {'id': 't1', 'text': 'Welcome'},
          },
          'setlist': [],
        });
      });
      final api =
          ServerApi(baseUrl: baseUrl, token: token, client: client);
      addTearDown(api.dispose);

      final light = await api.lightState();
      expect(light.streamEnabled, isFalse);
      expect(light.contentMode, 'bible');
      expect(light.bibleVersion, 'ESV');
      expect(light.tickerActiveId, 't1');
      expect(light.tickerQueue.single.text, 'Welcome');
    });
  });

  group('ServerApi token refresh', () {
    test('401 refreshes the JWT and retries successfully', () async {
      final seenAuth = <String?>[];
      final refreshed = <String>[];
      var refreshCalls = 0;
      final client = MockClient((request) async {
        if (request.url.path == '/api/auth/refresh') {
          refreshCalls++;
          expect(jsonDecode(request.body), {'token': token});
          return jsonResponse({'token': 'jwt-fresh'});
        }
        seenAuth.add(request.headers['Authorization']);
        if (seenAuth.length == 1) {
          return jsonResponse({'error': 'Invalid or expired token'}, 401);
        }
        return jsonResponse({'success': true, 'selectedLine': 2});
      });
      final api = ServerApi(
        baseUrl: baseUrl,
        token: token,
        client: client,
        onTokenRefresh: refreshed.add,
      );
      addTearDown(api.dispose);

      expect(await api.lyricsNext(), 2);
      expect(refreshCalls, 1);
      expect(seenAuth, ['Bearer $token', 'Bearer jwt-fresh']);
      expect(refreshed, ['jwt-fresh']);
      expect(api.token, 'jwt-fresh');
    });

    test('failed refresh throws authFailure and calls onAuthFailure', () async {
      final failures = <String>[];
      final client = MockClient((request) async {
        if (request.url.path == '/api/auth/refresh') {
          return jsonResponse({'error': 'Invalid or expired token'}, 401);
        }
        return jsonResponse({'error': 'Invalid or expired token'}, 401);
      });
      final api = ServerApi(
        baseUrl: baseUrl,
        token: token,
        client: client,
        onAuthFailure: failures.add,
      );
      addTearDown(api.dispose);

      await expectLater(
        api.lyricsNext(),
        throwsA(isA<ApiException>()
            .having((e) => e.authFailure, 'authFailure', isTrue)
            .having((e) => e.statusCode, 'statusCode', 401)),
      );
      expect(failures, hasLength(1));
      expect(failures.single, contains('Pairing expired'));
    });
  });
}
