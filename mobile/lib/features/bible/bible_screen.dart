/// Bible screen: reference quick-load ("John 3:16"), full-text search
/// with sentence-first ranking, search-all toggle, and translation list.
///
/// Sentence-first (Experimental on desktop) is ON by default here: a typed
/// sentence puts the verse containing the whole sentence first instead of
/// OR-matching single words.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../app/theme.dart';
import '../../core/models.dart';
import '../../core/server_api.dart';
import '../../state/providers.dart';

class BibleScreen extends ConsumerStatefulWidget {
  const BibleScreen({super.key});

  @override
  ConsumerState<BibleScreen> createState() => _BibleScreenState();
}

class _BibleScreenState extends ConsumerState<BibleScreen> {
  final _referenceController = TextEditingController();
  final _searchController = TextEditingController();
  bool _loadingBibles = false;
  bool _selectingBible = false;
  bool _loadingRef = false;
  bool _searching = false;
  bool _loadingVerseRef = false;
  bool _searchAll = false;
  bool _sentenceFirst = true;
  String? _message;
  String? _listError;
  String? _activeBible;
  String? _activeBibleId;
  List<BibleResult> _results = [];
  List<BibleInfo> _bibles = [];

  bool get _actionBusy =>
      _loadingRef || _searching || _loadingVerseRef || _selectingBible;

  @override
  void initState() {
    super.initState();
    Future.microtask(_loadBibles);
  }

  @override
  void dispose() {
    _referenceController.dispose();
    _searchController.dispose();
    super.dispose();
  }

  void _fail(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).clearSnackBars();
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message), behavior: SnackBarBehavior.floating),
    );
  }

  Future<void> _loadBibles() async {
    final api = ref.read(serverApiProvider);
    if (api == null) {
      if (mounted) setState(() => _listError = 'Not paired to a server');
      return;
    }
    setState(() => _loadingBibles = true);
    try {
      final res = await api.bibleList();
      if (mounted) {
        setState(() {
          _bibles = res.bibles;
          _activeBibleId = res.activeBibleId ?? res.activeBible?.id ?? res.bibles.firstOrNull?.id;
          _activeBible = res.activeBible?.name ?? res.bibles.firstOrNull?.name;
          _listError = null;
        });
      }
    } on ApiException catch (e) {
      if (mounted) setState(() => _listError = e.message);
    } catch (_) {
      if (mounted) setState(() => _listError = 'Could not reach the server');
    } finally {
      if (mounted) setState(() => _loadingBibles = false);
    }
  }

  Future<void> _loadReference() async {
    final reference = _referenceController.text.trim();
    if (reference.isEmpty || _actionBusy) return;
    final api = ref.read(serverApiProvider);
    if (api == null) {
      _fail('Not paired to a server');
      return;
    }
    setState(() {
      _loadingRef = true;
      _message = null;
    });
    try {
      await api.bibleReference(reference);
      if (mounted) {
        setState(() => _message = 'Loaded $reference');
      }
    } on ApiException catch (e) {
      if (mounted) {
        setState(() => _message = e.message);
        _fail(e.authFailure ? 'Pairing expired — reconnect' : e.message);
      }
    } catch (_) {
      if (mounted) {
        setState(() => _message = 'Could not reach the server');
        _fail('Could not reach the server');
      }
    } finally {
      if (mounted) setState(() => _loadingRef = false);
    }
  }

  Future<void> _search() async {
    final query = _searchController.text.trim();
    if (query.isEmpty || _actionBusy) return;
    final api = ref.read(serverApiProvider);
    if (api == null) {
      _fail('Not paired');
      return;
    }
    setState(() {
      _searching = true;
      _message = null;
    });
    try {
      final res = await api.bibleSearchFull(query,
          searchAll: _searchAll, experimental: _sentenceFirst);
      if (mounted) {
        setState(() {
          _results = res.results;
          _activeBible = res.activeBibleName ?? _activeBible;
          if (res.results.isEmpty) _message = 'No verses found';
        });
      }
    } on ApiException catch (e) {
      if (mounted) _fail('Search failed: ${e.message}');
    } catch (_) {
      if (mounted) _fail('Search failed — check connection');
    } finally {
      if (mounted) setState(() => _searching = false);
    }
  }

  Future<void> _selectBible(BibleInfo bible) async {
    if (_actionBusy || bible.id == _activeBibleId) return;
    final api = ref.read(serverApiProvider);
    if (api == null) {
      _fail('Not paired to a server');
      return;
    }
    setState(() => _selectingBible = true);
    try {
      await api.bibleSelect(bible.id);
      if (mounted) {
        setState(() {
          _activeBibleId = bible.id;
          _activeBible = bible.name;
          _message = 'Switched to ${bible.name}';
        });
      }
    } on ApiException catch (e) {
      if (mounted) {
        _fail(e.authFailure ? 'Pairing expired — reconnect' : e.message);
      }
    } catch (_) {
      if (mounted) _fail('Could not reach the server');
    } finally {
      if (mounted) setState(() => _selectingBible = false);
    }
  }

  Future<void> _loadVerse(BibleResult result) async {
    if (_actionBusy) return;
    final api = ref.read(serverApiProvider);
    if (api == null) {
      _fail('Not paired to a server');
      return;
    }
    final reference = result.reference.trim();
    if (reference.isEmpty) {
      _fail('Verse has no reference to load');
      return;
    }
    if (result.text.isEmpty) return;
    setState(() => _loadingVerseRef = true);
    try {
      await api.bibleReference(
        reference,
        text: result.text,
        bible: result.bible,
      );
      if (mounted) setState(() => _message = 'Loaded $reference');
    } on ApiException catch (e) {
      if (mounted) {
        _fail(e.authFailure ? 'Pairing expired — reconnect' : e.message);
      }
    } catch (_) {
      if (mounted) _fail('Could not reach the server');
    } finally {
      if (mounted) setState(() => _loadingVerseRef = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('Bible'),
        actions: [
          if (_activeBible != null)
            Padding(
              padding: const EdgeInsets.only(right: 12),
              child: Center(
                child: Text(_activeBible!,
                    style: const TextStyle(
                        fontSize: 12, color: AppTheme.textSecondary)),
              ),
            ),
          IconButton(
            icon: _loadingBibles
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2))
                : const Icon(Icons.refresh),
            tooltip: 'Refresh translations',
            onPressed: _loadingBibles ? null : _loadBibles,
          ),
        ],
      ),
      body: SafeArea(
        child: RefreshIndicator(
          onRefresh: _loadBibles,
          child: ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.all(16),
            children: [
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _referenceController,
                      textInputAction: TextInputAction.go,
                      onSubmitted: (_) => _loadReference(),
                      decoration: const InputDecoration(
                          hintText: 'Reference — John 3:16'),
                    ),
                  ),
                  const SizedBox(width: 12),
                  FilledButton(
                    onPressed: _actionBusy ? null : _loadReference,
                    child: _loadingRef
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child:
                                CircularProgressIndicator(strokeWidth: 2))
                        : const Text('LOAD'),
                  ),
                ],
              ),
              if (_listError != null) ...[
                const SizedBox(height: 8),
                Text(_listError!,
                    style: const TextStyle(color: AppTheme.danger)),
              ],
              if (_listError == null && _bibles.isEmpty) ...[
                const SizedBox(height: 8),
                const Text(
                  'No Bible translations loaded. Import one on the desktop app '
                  '(User Preferences > Bible), then refresh.',
                  style: TextStyle(color: AppTheme.textSecondary),
                ),
              ],
              if (_bibles.isNotEmpty) ...[
                const SizedBox(height: 8),
                Wrap(
                  spacing: 8,
                  runSpacing: 4,
                  children: [
                    for (final b in _bibles)
                      ChoiceChip(
                        label: Text(b.name),
                        selected: _activeBibleId != null
                            ? b.id == _activeBibleId
                            : b.name == _activeBible,
                        onSelected: _actionBusy ? null : (_) => _selectBible(b),
                      ),
                  ],
                ),
              ],
              if (_message != null) ...[
                const SizedBox(height: 8),
                Text(_message!,
                    style: TextStyle(color: AppTheme.textSecondary)),
              ],
              const SizedBox(height: 24),
              TextField(
                controller: _searchController,
                textInputAction: TextInputAction.search,
                onSubmitted: (_) => _search(),
                decoration: InputDecoration(
                  hintText: 'Search verses — try a whole sentence',
                  suffixIcon: IconButton(
                    icon: _searching
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child:
                                CircularProgressIndicator(strokeWidth: 2))
                        : const Icon(Icons.search),
                    tooltip: 'Search',
                    onPressed: _actionBusy ? null : _search,
                  ),
                ),
              ),
              const SizedBox(height: 8),
              Row(
                children: [
                  FilterChip(
                    label: const Text('Sentence-first'),
                    selected: _sentenceFirst,
                    onSelected: (v) => setState(() => _sentenceFirst = v),
                  ),
                  const SizedBox(width: 8),
                  FilterChip(
                    label: const Text('All translations'),
                    selected: _searchAll,
                    onSelected: (v) => setState(() => _searchAll = v),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              for (final result in _results)
                Card(
                  color: AppTheme.surface,
                  child: ListTile(
                    title: Text(
                      result.reference.isEmpty ? 'Result' : result.reference,
                      style: const TextStyle(fontWeight: FontWeight.w600),
                    ),
                    subtitle: Text(result.text, maxLines: 3),
                    isThreeLine: result.text.length > 80,
                    onTap: _actionBusy ? null : () => _loadVerse(result),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

extension<T> on List<T> {
  T? get firstOrNull => isEmpty ? null : first;
}
