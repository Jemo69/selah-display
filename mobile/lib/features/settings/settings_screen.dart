/// Settings screen: live connection status, reconnect/test controls, re-pair,
/// and forget pairing.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../app/theme.dart';
import '../../core/server_api.dart';
import '../../core/socket_service.dart' show ConnectionPhase, ConnectionStatus;
import '../../state/providers.dart';

class SettingsScreen extends ConsumerStatefulWidget {
  const SettingsScreen({super.key});

  @override
  ConsumerState<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends ConsumerState<SettingsScreen> {
  bool _reconnectBusy = false;
  bool _testBusy = false;

  void _snack(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).clearSnackBars();
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message), behavior: SnackBarBehavior.floating),
    );
  }

  Future<void> _reconnect() async {
    if (_reconnectBusy) return;
    setState(() => _reconnectBusy = true);
    try {
      await ref.read(sessionProvider.notifier).reconnect();
    } finally {
      if (mounted) setState(() => _reconnectBusy = false);
    }
  }

  Future<void> _testConnection() async {
    if (_testBusy) return;
    final api = ref.read(serverApiProvider);
    if (api == null) {
      _snack('Not paired');
      return;
    }
    setState(() => _testBusy = true);
    try {
      final body = await api.status();
      final files = body['lyricsCount'] ?? body['totalLyrics'];
      final setlist = body['setlistCount'];
      final detail = (files != null && setlist != null)
          ? ' — $files lyric lines, $setlist setlist items'
          : '';
      _snack('Server reachable$detail');
    } catch (e) {
      final message = e is ApiException ? e.message : e.toString();
      _snack('Connection test failed: $message');
    } finally {
      if (mounted) setState(() => _testBusy = false);
    }
  }

  Future<void> _confirmForget() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Forget pairing?'),
        content: const Text(
          'This removes the saved connection to this Selah server. '
          'You will need to pair again to control it.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(
              backgroundColor: AppTheme.danger,
              foregroundColor: Colors.white,
            ),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('Forget'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    await ref.read(sessionProvider.notifier).forget();
    if (mounted) context.go('/connect');
  }

  @override
  Widget build(BuildContext context) {
    final session = ref.watch(sessionProvider).valueOrNull;
    final connection = session?.connection;
    final status = ref.watch(connectionStatusProvider);
    final label = _statusLabel(status);
    final color = status.isConnected
        ? AppTheme.accent
        : label == 'Pairing expired'
        ? AppTheme.danger
        : AppTheme.textSecondary;
    final detail = (status.error?.trim().isNotEmpty ?? false)
        ? status.error!.trim()
        : session?.connectError;

    return Scaffold(
      appBar: AppBar(title: const Text('Settings')),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            Card(
              color: AppTheme.surface,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    ListTile(
                      contentPadding: EdgeInsets.zero,
                      leading: const Icon(Icons.dns, size: 32),
                      title: Text(connection?.serverName ?? 'Not connected'),
                      subtitle: connection == null
                          ? const Text('No saved pairing')
                          : Text('${connection.host}:${connection.port}'),
                    ),
                    const SizedBox(height: 4),
                    _StatusPill(label: label, color: color),
                    if (detail != null && detail.trim().isNotEmpty) ...[
                      const SizedBox(height: 8),
                      Text(
                        detail.trim(),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 12,
                          color: AppTheme.danger,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
            const SizedBox(height: 12),
            FilledButton.tonalIcon(
              onPressed: () => context.go('/connect'),
              icon: const Icon(Icons.swap_horiz),
              label: const Text('Switch server'),
            ),
            const SizedBox(height: 12),
            if (connection != null && !status.isConnected) ...[
              FilledButton.icon(
                onPressed: _reconnectBusy ? null : _reconnect,
                icon: _reconnectBusy
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Icon(Icons.refresh),
                label: const Text('Reconnect'),
              ),
              const SizedBox(height: 12),
            ],
            OutlinedButton.icon(
              onPressed: _testBusy ? null : _testConnection,
              icon: _testBusy
                  ? const SizedBox(
                      width: 16,
                      height: 16,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.wifi_tethering),
              label: const Text('Test connection'),
            ),
            const SizedBox(height: 12),
            OutlinedButton.icon(
              style: OutlinedButton.styleFrom(
                foregroundColor: AppTheme.danger,
                side: BorderSide(color: AppTheme.danger.withValues(alpha: 0.5)),
              ),
              onPressed: _confirmForget,
              icon: const Icon(Icons.link_off),
              label: const Text('Forget pairing'),
            ),
            const SizedBox(height: 32),
            Center(
              child: Column(
                children: [
                  const Text(
                    'Selah Controller',
                    style: TextStyle(color: AppTheme.textSecondary),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    'v1.1.0',
                    style: TextStyle(
                      fontSize: 12,
                      color: AppTheme.textSecondary,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

String _statusLabel(ConnectionStatus status) {
  if (status.authFailure || status.isTerminalFailure) return 'Pairing expired';
  switch (status.phase) {
    case ConnectionPhase.connected:
      return 'Connected';
    case ConnectionPhase.reconnecting:
      return 'Reconnecting';
    case ConnectionPhase.connecting:
      return 'Connecting';
    case ConnectionPhase.disconnected:
    case ConnectionPhase.failed:
      return 'Disconnected';
  }
}

class _StatusPill extends StatelessWidget {
  const _StatusPill({required this.label, required this.color});
  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.15),
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: color.withValues(alpha: 0.5)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(
            label == 'Connected' ? Icons.check_circle : Icons.cloud_off,
            size: 14,
            color: color,
          ),
          const SizedBox(width: 6),
          Text(
            label,
            style: TextStyle(
              color: color,
              fontSize: 12,
              fontWeight: FontWeight.w700,
            ),
          ),
        ],
      ),
    );
  }
}
