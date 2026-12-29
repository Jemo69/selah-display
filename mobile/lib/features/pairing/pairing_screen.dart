/// Pairing screen: numeric keypad or pasted 6-digit join code → JWT exchange.
library;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../app/theme.dart';
import '../../core/models.dart';
import '../../core/pairing_store.dart';
import '../../core/server_api.dart';
import '../../core/socket_service.dart' show SocketConnectFailure;
import '../../state/providers.dart';

class PairingScreen extends ConsumerStatefulWidget {
  const PairingScreen({super.key, this.server, this.initialJoinCode});
  final DiscoveredServer? server;
  final String? initialJoinCode;

  @override
  ConsumerState<PairingScreen> createState() => _PairingScreenState();
}

class _PairingScreenState extends ConsumerState<PairingScreen> {
  final _codeController = TextEditingController();
  String _code = '';
  String? _error;
  bool _submitting = false;

  @override
  void initState() {
    super.initState();
    final prefill = widget.initialJoinCode;
    if (widget.server != null &&
        prefill != null &&
        RegExp(r'^\d{6}$').hasMatch(prefill)) {
      _code = prefill;
      _codeController.text = prefill;
      WidgetsBinding.instance.addPostFrameCallback((_) => _submit());
    }
  }

  @override
  void dispose() {
    _codeController.dispose();
    super.dispose();
  }

  void _setCode(String value) {
    if (_submitting) return;
    final digits = value.replaceAll(RegExp(r'\D'), '');
    final code = digits.length > 6 ? digits.substring(0, 6) : digits;
    setState(() {
      _code = code;
      _error = null;
    });
    if (_codeController.text != code) {
      _codeController.value = TextEditingValue(
        text: code,
        selection: TextSelection.collapsed(offset: code.length),
      );
    }
    if (code.length == 6) _submit();
  }

  Future<void> _pasteCode() async {
    final data = await Clipboard.getData(Clipboard.kTextPlain);
    final text = data?.text ?? '';
    final match = RegExp(r'\d{6}').firstMatch(text);
    final digits = match?.group(0) ?? text.replaceAll(RegExp(r'\D'), '');
    if (digits.isEmpty || !mounted) return;
    _setCode(digits);
  }

  Future<void> _submit() async {
    final server = widget.server;
    if (server == null || _submitting || _code.length != 6 || !mounted) return;
    setState(() {
      _submitting = true;
      _error = null;
    });

    try {
      final saved = await ref.read(pairingStoreProvider).load();
      final deviceId = saved?.deviceId ?? generateDeviceId();
      final connection = await ServerApi.pairWithJoinCode(
        server: server,
        joinCode: _code,
        deviceId: deviceId,
      );
      // pair() awaits the socket handshake, so /control opens already live.
      await ref.read(sessionProvider.notifier).pair(connection);
      if (mounted) context.go('/control');
    } on SocketConnectFailure catch (e) {
      _error = e.isAuthError
          ? 'Desktop rejected the pairing — restart the app and retry'
          : 'Paired, but could not reach ${server.host}:${server.port}';
    } on ApiException catch (e) {
      _error = e.statusCode == 423
          ? 'Too many attempts — wait a minute and try again'
          : 'Wrong code. Check the number on the desktop screen.';
    } catch (e) {
      _error = 'Could not reach ${server.host}:${server.port}';
    } finally {
      if (mounted) {
        setState(() {
          _submitting = false;
          _code = '';
          _codeController.clear();
        });
      }
    }
  }

  void _goBack() => context.go('/connect');

  @override
  Widget build(BuildContext context) {
    final server = widget.server;
    if (server == null) {
      return Scaffold(
        appBar: AppBar(title: const Text('Pair with Selah')),
        body: SafeArea(
          child: Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Icon(Icons.error_outline,
                      size: 56, color: AppTheme.danger),
                  const SizedBox(height: 16),
                  const Text(
                    'No Selah device selected. Go back and pick a device or scan its QR code.',
                    textAlign: TextAlign.center,
                    style: TextStyle(fontSize: 16),
                  ),
                  const SizedBox(height: 24),
                  FilledButton.icon(
                    onPressed: _goBack,
                    icon: const Icon(Icons.arrow_back),
                    label: const Text('Back to devices'),
                  ),
                ],
              ),
            ),
          ),
        ),
      );
    }

    return Scaffold(
      appBar: AppBar(
        title: Text('Pair with ${server.name}'),
        leading: IconButton(
          icon: const Icon(Icons.arrow_back),
          tooltip: 'Back to devices',
          onPressed: _goBack,
        ),
      ),
      body: SafeArea(
        child: Column(
          children: [
            const Padding(
              padding: EdgeInsets.all(16),
              child: Text(
                'Type or paste the 6-digit code shown on the desktop',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 16),
              ),
            ),
            _CodeDots(code: _code),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 12),
              child: Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _codeController,
                      enabled: !_submitting,
                      keyboardType: TextInputType.number,
                      inputFormatters: [FilteringTextInputFormatter.digitsOnly],
                      textAlign: TextAlign.center,
                      decoration: const InputDecoration(
                        hintText: 'Type or paste 6-digit code',
                        counterText: '',
                      ),
                      onChanged: _setCode,
                    ),
                  ),
                  const SizedBox(width: 8),
                  IconButton(
                    icon: const Icon(Icons.paste),
                    tooltip: 'Paste code',
                    onPressed: _submitting ? null : _pasteCode,
                  ),
                ],
              ),
            ),
            if (_submitting)
              const Padding(
                padding: EdgeInsets.all(8),
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
            if (_error != null) ...[
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Text(
                  _error!,
                  textAlign: TextAlign.center,
                  style: const TextStyle(color: AppTheme.danger),
                ),
              ),
              TextButton.icon(
                onPressed: _goBack,
                icon: const Icon(Icons.arrow_back),
                label: const Text('Cancel and pick another device'),
              ),
            ],
            Expanded(
              child: _Keypad(
                enabled: !_submitting,
                onDigit: (digit) => _setCode('$_code$digit'),
                onBackspace: () {
                  if (_code.isEmpty) return;
                  _setCode(_code.substring(0, _code.length - 1));
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _CodeDots extends StatelessWidget {
  const _CodeDots({required this.code});
  final String code;

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisAlignment: MainAxisAlignment.center,
      children: List.generate(6, (i) {
        final filled = i < code.length;
        return Container(
          width: 44,
          height: 56,
          margin: const EdgeInsets.symmetric(horizontal: 6),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: AppTheme.surfaceAlt,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(
              color: filled ? AppTheme.accent : AppTheme.surfaceAlt,
              width: 2,
            ),
          ),
          child: filled
              ? const Text(
                  '•',
                  style: TextStyle(fontSize: 32, height: 1),
                )
              : null,
        );
      }),
    );
  }
}

class _Keypad extends StatelessWidget {
  const _Keypad({
    required this.enabled,
    required this.onDigit,
    required this.onBackspace,
  });
  final bool enabled;
  final ValueChanged<String> onDigit;
  final VoidCallback onBackspace;

  @override
  Widget build(BuildContext context) {
    const rows = [
      ['1', '2', '3'],
      ['4', '5', '6'],
      ['7', '8', '9'],
      ['', '0', '⌫'],
    ];

    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 360),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final row in rows)
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                children: [
                  for (final key in row)
                    if (key.isEmpty)
                      const SizedBox(width: 88, height: 72)
                    else ...[
                      const SizedBox(width: 8),
                      Expanded(
                        child: AspectRatio(
                          aspectRatio: 1.2,
                          child: Padding(
                            padding: const EdgeInsets.all(4),
                            child: OutlinedButton(
                              style: OutlinedButton.styleFrom(
                                textStyle: const TextStyle(
                                  fontSize: 28,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                              onPressed: enabled
                                  ? (key == '⌫'
                                      ? onBackspace
                                      : () => onDigit(key))
                                  : null,
                              child: Text(key),
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                    ],
                ],
              ),
          ],
        ),
      ),
    );
  }
}
