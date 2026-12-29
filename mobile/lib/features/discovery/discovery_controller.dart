/// Discovery controller: hybrid mDNS + subnet sweep, plus manual/QR entry.
library;

import 'dart:io' show Platform;

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:permission_handler/permission_handler.dart';

import '../../core/models.dart';
import '../../core/network_utils.dart';
import '../../state/providers.dart';

class DiscoveryState {
  const DiscoveryState({
    this.servers = const [],
    this.scanning = false,
    this.error,
    this.joinCode,
  });

  final List<DiscoveredServer> servers;
  final bool scanning;
  final String? error;

  /// Join code captured from a scanned QR payload; pairing can prefill it.
  final String? joinCode;
}

class DiscoveryNotifier extends Notifier<DiscoveryState> {
  @override
  DiscoveryState build() => const DiscoveryState();

  Future<void> scan() async {
    state = state.copyWith(scanning: true, clearError: true);
    // The subnet sweep reads the Wi-Fi IP, which needs location permission
    // on Android 10+. Request it once; mDNS still runs regardless.
    if (Platform.isAndroid) {
      try {
        if (!await Permission.locationWhenInUse.isGranted) {
          await Permission.locationWhenInUse.request();
        }
      } catch (_) {
        // Best-effort: discovery degrades to mDNS + manual IP / QR.
      }
    }
    try {
      final results = await ref.read(discoveryServiceProvider).discover();
      if (results.isEmpty) {
        if (state.servers.isEmpty) {
          state = DiscoveryState(
            joinCode: state.joinCode,
            error:
                'No Selah found on this network — use manual IP or QR below.',
          );
        } else {
          // Transient miss: keep the last good list instead of blanking.
          state = state.copyWith(scanning: false);
        }
      } else {
        state = state.copyWith(
          servers: results,
          scanning: false,
          clearError: true,
        );
      }
    } catch (e) {
      if (state.servers.isEmpty) {
        state = state.copyWith(
          servers: const [],
          scanning: false,
          error: 'Network discovery unavailable: $e',
        );
      } else {
        state = state.copyWith(scanning: false);
      }
      return;
    }
  }

  /// Parses `host`, `host:port`, or a full URL and verifies the host actually
  /// runs Selah before adding it to the list. Returns the added server and any
  /// `joinCode` from the input; clears a previously captured QR join code.
  Future<({DiscoveredServer server, String? joinCode})?> addManualServer(
      String rawInput) async {
    final parsed = NetworkUtils.parseServerInput(rawInput);
    if (parsed == null) {
      state = state.copyWith(
        error: 'Enter a valid IP address or hostname.',
        clearJoinCode: true,
      );
      return null;
    }
    final server = await _verifyAndAdd(
      parsed.host,
      parsed.port,
      joinCode: parsed.joinCode,
    );
    if (server == null) return null;
    return (server: server, joinCode: parsed.joinCode);
  }

  Future<({DiscoveredServer server, String? joinCode})?> addQrPayload(
      String payload) async {
    final parsed = NetworkUtils.parseQrPayload(payload);
    if (parsed == null || parsed.host.isEmpty) {
      state = state.copyWith(error: 'Invalid QR code', clearJoinCode: true);
      return null;
    }
    final code = parsed.joinCode.isEmpty ? null : parsed.joinCode;
    final server = await _verifyAndAdd(parsed.host, parsed.port, joinCode: code);
    if (server == null) return null;
    return (server: server, joinCode: code);
  }

  Future<DiscoveredServer?> _verifyAndAdd(
    String host,
    int port, {
    String? joinCode,
  }) async {
    state = state.copyWith(
      scanning: true,
      error: null,
      joinCode: joinCode,
      clearJoinCode: joinCode == null,
    );
    try {
      final server =
          await ref.read(discoveryServiceProvider).verifyHost(host, port);
      if (server == null) {
        state = state.copyWith(
          scanning: false,
          error: 'No Selah responded at $host:$port',
        );
        return null;
      }
      final servers = [...state.servers]..remove(server);
      servers.add(server);
      state = state.copyWith(
        servers: servers,
        scanning: false,
        error: null,
      );
      return server;
    } catch (e) {
      state = state.copyWith(
        scanning: false,
        error: 'Could not verify $host:$port: $e',
      );
      return null;
    }
  }
}

extension on DiscoveryState {
  DiscoveryState copyWith({
    List<DiscoveredServer>? servers,
    bool? scanning,
    String? error,
    String? joinCode,
    bool clearError = false,
    bool clearJoinCode = false,
  }) =>
      DiscoveryState(
        servers: servers ?? this.servers,
        scanning: scanning ?? this.scanning,
        error: clearError ? null : (error ?? this.error),
        joinCode: clearJoinCode ? null : (joinCode ?? this.joinCode),
      );
}

final discoveryProvider =
    NotifierProvider<DiscoveryNotifier, DiscoveryState>(DiscoveryNotifier.new);
