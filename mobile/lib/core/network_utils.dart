import 'dart:convert';

class NetworkUtils {
  static final RegExp _urlHost = RegExp(r'^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?//([^/:?#]+)');
  static final RegExp _hostName = RegExp(r'^[a-zA-Z0-9.-]+$');

  /// Tailscale CGNAT 100.64.0.0/10 — the tailnet range phones use off-site.
  static bool isTailscaleIp(String host) {
    final parts = host.split('.');
    if (parts.length != 4) return false;
    final nums = parts.map(int.tryParse).toList();
    if (nums.any((n) => n == null)) return false;
    final vals = nums.cast<int>();
    if (vals.any((n) => n < 0 || n > 255)) return false;
    return vals[0] == 100 && vals[1] >= 64 && vals[1] <= 127;
  }

  static bool isTailnetHostname(String host) {
    final h = host.toLowerCase();
    return h.endsWith('.ts.net') || h.contains('.tailscale');
  }

  static bool isLocalHostname(String hostname) {
    final normalized = hostname.toLowerCase();
    if (normalized.isEmpty) return false;
    return normalized == 'localhost' ||
        normalized == '::1' ||
        normalized == '[::1]' ||
        normalized == '0.0.0.0' ||
        normalized.startsWith('127.') ||
        isTailscaleIp(normalized) ||
        isTailnetHostname(normalized);
  }

  /// Extracts the host portion of a user-entered value. Accepts bare IPs,
  /// Tailscale MagicDNS names (my-pc.tail123.ts.net), hostnames, ports,
  /// and full URLs like `http://192.168.1.50:4000`.
  static String parseHost(String value, {int? port}) {
    var input = value.trim();
    if (input.isEmpty) return '';
    final match = _urlHost.firstMatch(input);
    if (match != null) {
      input = match.group(1)!;
    }
    input = input.replaceAll(RegExp(r'^\[|\]$'), '');
    if (input.contains('/')) {
      input = input.split('/').first;
    }
    // Strip a trailing :port for parse — the caller keeps the port itself.
    final colon = input.lastIndexOf(':');
    if (colon > 0 && !input.substring(colon + 1).contains(':')) {
      final maybePort = input.substring(colon + 1);
      if (int.tryParse(maybePort) != null && !input.startsWith('[')) {
        input = input.substring(0, colon);
      }
    }
    return input.trim();
  }

  /// Parses a URL (`http://ip:port/?client=mobile&joinCode=123456`) or
  /// `host[:port][/path]` into its host, port (default 4000), and optional
  /// `joinCode` query parameter. Returns null when no valid host is present.
  static ({String host, int port, String? joinCode})? parseServerInput(
      String value) {
    final trimmed = value.trim();
    if (trimmed.isEmpty) return null;
    final queryStart = trimmed.indexOf('?');
    final withoutQuery =
        queryStart >= 0 ? trimmed.substring(0, queryStart) : trimmed;
    final hasScheme = withoutQuery.contains('://');
    final uri = Uri.tryParse(
      hasScheme ? withoutQuery : 'http://$withoutQuery',
    );
    final host = _normalizeHost(
      uri != null && uri.host.isNotEmpty ? uri.host : withoutQuery,
    );
    if (!_hostName.hasMatch(host)) return null;
    if (!hasScheme && !host.contains('.')) return null;
    // Uri.port reports the scheme's default (80/443) when no port is given;
    // Selah listens on 4000 unless a port is explicit.
    final port = uri != null && uri.hasPort ? uri.port : 4000;
    final params = queryStart >= 0
        ? Uri.splitQueryString(
            trimmed.substring(queryStart + 1).split('#').first,
          )
        : const <String, String>{};
    final code = params['joinCode']?.trim() ?? '';
    return (host: host, port: port, joinCode: code.isEmpty ? null : code);
  }

  static String _normalizeHost(Object? value) => parseHost(value?.toString() ?? '');

  /// Parses a QR payload of the form `http://ip:port/?client=mobile&joinCode=123456`
  /// or JSON `{host, port, joinCode}`. Host may be an IP, a Tailscale
  /// 100.x address, or a MagicDNS name.
  static ({String host, int port, String joinCode})? parseQrPayload(String payload) {
    final trimmed = payload.trim();
    if (trimmed.startsWith('{')) {
      try {
        final decoded = jsonDecode(trimmed);
        if (decoded is Map) {
          final host = _normalizeHost(decoded['host']);
          if (!_hostName.hasMatch(host)) return null;
          final port = int.tryParse(decoded['port']?.toString() ?? '') ?? 4000;
          if (port <= 0 || port > 65535) return null;
          return (
            host: host,
            port: port,
            joinCode: decoded['joinCode']?.toString().trim() ?? '',
          );
        }
      } catch (_) {
        return null;
      }
      return null;
    }
    final parsed = parseServerInput(trimmed);
    if (parsed == null) return null;
    return (
      host: parsed.host,
      port: parsed.port,
      joinCode: parsed.joinCode ?? '',
    );
  }

  /// /24 host list for subnet sweeps. Tailscale IPs share 100.64/10, not a
  /// /24 with the phone, so sweeping there rarely finds peers — the caller
  /// still tries (cheap) but manual IP + QR is the primary tailnet path.
  static List<String> subnetHosts(String deviceIp, {int port = 4000}) {
    final parts = deviceIp.split('.');
    if (parts.length != 4) return const [];
    if (isTailscaleIp(deviceIp)) {
      // Only probe the same /24 slice — a full 4M sweep is pointless.
      final prefix = parts.sublist(0, 3).join('.');
      return [for (var i = 1; i <= 254; i++) '$prefix.$i'];
    }
    final prefix = parts.sublist(0, 3).join('.');
    return [for (var i = 1; i <= 254; i++) '$prefix.$i'];
  }
}
