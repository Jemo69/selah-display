/// Service run-sheet clock (scheduler): view the loaded plan, start /
/// pause / resume / stop, step next / prev, and see the live countdown.
///
/// Mirrors the desktop scheduler — same authoritative server state over
/// REST (works even when the socket is reconnecting on Tailscale).
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../app/theme.dart';
import '../../core/models.dart';
import '../../state/providers.dart';

/// Clock used for the live countdown; defaults to [DateTime.now] and is
/// overridable so countdown ticks can be tested deterministically.
DateTime Function() countdownNow = DateTime.now;

/// Clamp negative durations to 00:00 and render hours for plans >= 60 min.
String formatRemaining(int ms) {
  final s = (ms.clamp(0, 1 << 31) / 1000).ceil();
  final h = s ~/ 3600;
  final m = (s % 3600) ~/ 60;
  final r = s % 60;
  final mm = m.toString().padLeft(2, '0');
  final ss = r.toString().padLeft(2, '0');
  return h > 0 ? '${h.toString().padLeft(2, '0')}:$mm:$ss' : '$mm:$ss';
}

List<Map<String, dynamic>> _scheduleItems(ScheduleSnapshot snapshot) {
  final sched = snapshot.raw['schedule'];
  if (sched is! Map) return const [];
  final items = sched['items'];
  if (items is! List) return const [];
  return items
      .whereType<Map>()
      .map((item) => Map<String, dynamic>.from(item))
      .toList();
}

String? _itemDuration(Map<String, dynamic> item) {
  final minutes = item['minutes'] ?? item['durationMinutes'];
  if (minutes is num) {
    return formatRemaining((minutes * 60000).round());
  }
  final ms = item['durationMs'];
  if (ms is num) return formatRemaining(ms.toInt());
  return null;
}

class ScheduleScreen extends ConsumerStatefulWidget {
  const ScheduleScreen({super.key});

  @override
  ConsumerState<ScheduleScreen> createState() => _ScheduleScreenState();
}

class _ScheduleScreenState extends ConsumerState<ScheduleScreen> {
  Timer? _countdown;
  bool _busy = false;
  String? _loadError;

  @override
  void initState() {
    super.initState();
    Future.microtask(_refresh);
  }

  @override
  void dispose() {
    _countdown?.cancel();
    super.dispose();
  }

  void _showError(String message) {
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(
        SnackBar(content: Text(message), behavior: SnackBarBehavior.floating),
      );
  }

  Future<void> _refresh() async {
    setState(() => _busy = true);
    final err = await ref.read(scheduleProvider.notifier).refresh();
    if (!mounted) return;
    setState(() {
      _busy = false;
      _loadError = err;
    });
    if (err != null) _showError(err);
  }

  Future<void> _control(String action, {Map<String, dynamic>? extra}) async {
    setState(() => _busy = true);
    final err = await ref
        .read(scheduleProvider.notifier)
        .control(action, extra: extra);
    if (!mounted) return;
    setState(() => _busy = false);
    if (err != null) _showError(err);
  }

  void _syncCountdown(String status) {
    if (status == 'running') {
      _countdown ??= Timer.periodic(const Duration(seconds: 1), (_) {
        if (mounted) setState(() {});
      });
    } else {
      _countdown?.cancel();
      _countdown = null;
    }
  }

  @override
  Widget build(BuildContext context) {
    final snap = ref.watch(scheduleProvider);
    final show = ref.watch(showStateProvider);
    final loaded = snap.loaded || show.scheduleLoaded;
    final status = snap.loaded ? snap.status : show.scheduleStatus;
    final name = snap.name.isNotEmpty ? snap.name : show.scheduleName;
    _syncCountdown(status);

    final items = _scheduleItems(snap);

    return Scaffold(
      appBar: AppBar(
        title: const Text('Schedule'),
        actions: [
          IconButton(
            icon: const Icon(Icons.refresh),
            tooltip: 'Refresh',
            onPressed: _busy ? null : _refresh,
          ),
        ],
      ),
      body: SafeArea(
        child: RefreshIndicator(
          onRefresh: _refresh,
          child: !loaded
              ? ListView(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.all(32),
                  children: [
                    SizedBox(
                      height: 240,
                      child: Center(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(
                              Icons.schedule,
                              size: 64,
                              color: AppTheme.textSecondary,
                            ),
                            const SizedBox(height: 12),
                            Text(
                              _loadError != null
                                  ? 'Could not load the schedule.\n$_loadError'
                                  : 'No schedule loaded.\nLoad one on the desktop to drive it from here.',
                              textAlign: TextAlign.center,
                              style: TextStyle(color: AppTheme.textSecondary),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ],
                )
              : ListView(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.all(16),
                  children: [
                    _StatusCard(
                      name: name.isEmpty ? 'Service run-sheet' : name,
                      status: status,
                      snapshot: snap,
                    ),
                    const SizedBox(height: 12),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: [
                        _CtlButton(
                          icon: Icons.play_arrow,
                          label: 'Start',
                          enabled:
                              !_busy &&
                              (status == 'idle' || status == 'finished'),
                          onPressed: () => _control('start'),
                        ),
                        _CtlButton(
                          icon: Icons.pause,
                          label: 'Pause',
                          enabled: !_busy && status == 'running',
                          onPressed: () => _control('pause'),
                        ),
                        _CtlButton(
                          icon: Icons.play_circle,
                          label: 'Resume',
                          enabled: !_busy && status == 'paused',
                          onPressed: () => _control('resume'),
                        ),
                        _CtlButton(
                          icon: Icons.stop,
                          label: 'Stop',
                          enabled:
                              !_busy &&
                              (status == 'running' || status == 'paused'),
                          onPressed: () => _control('stop'),
                        ),
                        _CtlButton(
                          icon: Icons.skip_previous,
                          label: 'Prev',
                          enabled: !_busy && snap.itemCount > 0,
                          onPressed: () => _control('prev'),
                        ),
                        _CtlButton(
                          icon: Icons.skip_next,
                          label: 'Next',
                          enabled: !_busy && snap.itemCount > 0,
                          onPressed: () => _control('next'),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    if (snap.itemCount > 0) ...[
                      Text(
                        'ITEM ${snap.itemIndex + 1} OF ${snap.itemCount}',
                        style: const TextStyle(
                          fontSize: 11,
                          letterSpacing: 1.4,
                          fontWeight: FontWeight.w700,
                          color: AppTheme.textSecondary,
                        ),
                      ),
                      const SizedBox(height: 6),
                      if (items.isNotEmpty)
                        ...List.generate(items.length, (i) {
                          final item = items[i];
                          final active = i == snap.itemIndex;
                          final duration = _itemDuration(item);
                          return Card(
                            color: active
                                ? AppTheme.accentDim.withValues(alpha: 0.35)
                                : AppTheme.surface,
                            child: ListTile(
                              leading: Text(
                                '${i + 1}',
                                style: TextStyle(
                                  fontWeight: FontWeight.w700,
                                  color: active
                                      ? AppTheme.accent
                                      : AppTheme.textSecondary,
                                ),
                              ),
                              title: Text(
                                (item['name'] ?? 'Item ${i + 1}').toString(),
                                style: TextStyle(
                                  fontWeight: active
                                      ? FontWeight.w700
                                      : FontWeight.w500,
                                  color: active ? AppTheme.accent : null,
                                ),
                              ),
                              trailing: duration == null
                                  ? null
                                  : Text(
                                      duration,
                                      style: TextStyle(
                                        color: active
                                            ? AppTheme.accent
                                            : AppTheme.textSecondary,
                                      ),
                                    ),
                            ),
                          );
                        })
                      else if (snap.currentItemName.isNotEmpty)
                        Card(
                          color: AppTheme.surface,
                          child: ListTile(
                            leading: const Icon(
                              Icons.radio_button_checked,
                              color: AppTheme.accent,
                            ),
                            title: Text(
                              snap.currentItemName,
                              style: const TextStyle(
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ),
                        ),
                    ],
                  ],
                ),
        ),
      ),
    );
  }
}

class _StatusCard extends StatelessWidget {
  const _StatusCard({
    required this.name,
    required this.status,
    required this.snapshot,
  });
  final String name;
  final String status;
  final ScheduleSnapshot snapshot;

  @override
  Widget build(BuildContext context) {
    final isRunning = status == 'running';
    final int? remainingMs;
    if (isRunning && snapshot.endEpochMs != null) {
      remainingMs =
          (snapshot.endEpochMs! - countdownNow().millisecondsSinceEpoch)
              .clamp(0, 1 << 31)
              .toInt();
    } else {
      remainingMs = snapshot.remainingMs;
    }
    return Container(
      padding: const EdgeInsets.all(20),
      decoration: BoxDecoration(
        color: AppTheme.surface,
        borderRadius: BorderRadius.circular(14),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            name,
            style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w700),
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 10,
                  vertical: 4,
                ),
                decoration: BoxDecoration(
                  color: isRunning
                      ? AppTheme.accentDim.withValues(alpha: 0.45)
                      : AppTheme.surfaceAlt,
                  borderRadius: BorderRadius.circular(999),
                ),
                child: Text(
                  status.toUpperCase(),
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w700,
                    color: isRunning ? AppTheme.accent : AppTheme.textSecondary,
                  ),
                ),
              ),
              const SizedBox(width: 12),
              if (remainingMs != null)
                Text(
                  formatRemaining(remainingMs),
                  style: const TextStyle(
                    fontSize: 28,
                    fontWeight: FontWeight.w700,
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class _CtlButton extends StatelessWidget {
  const _CtlButton({
    required this.icon,
    required this.label,
    required this.enabled,
    required this.onPressed,
  });
  final IconData icon;
  final String label;
  final bool enabled;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    return FilledButton.icon(
      onPressed: enabled ? onPressed : null,
      icon: Icon(icon, size: 20),
      label: Text(label),
    );
  }
}
