/**
 * A cookieless device id for the email sign-up cooldown
 * (apps/api/src/lib/signup-cooldown.ts): a SHA-256 of browser traits that stay
 * the same across private windows and cleared storage - graphics stack,
 * screen, timezone, languages, CPU. Nothing is stored on the device.
 *
 * It is a hint, not proof: browsers with fingerprint protection add noise and
 * get a fresh id, and the server checks the IP regardless. Never throws; an
 * empty string means "no id" and the server skips the device half.
 *
 * A copy of apps/web/src/lib/device-signal.ts (apps/web is mirrored on its own,
 * so neither can import the other). Keep the two in step.
 */

function canvasTrait(): string {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 60;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    ctx.textBaseline = 'top';
    ctx.font = "16px 'Arial'";
    ctx.fillStyle = '#f60';
    ctx.fillRect(100, 1, 62, 20);
    ctx.fillStyle = '#069';
    ctx.fillText('dosya.dev \u{1F4C1} sign-up', 2, 15);
    ctx.fillStyle = 'rgba(102, 204, 0, 0.7)';
    ctx.fillText('dosya.dev \u{1F4C1} sign-up', 4, 17);
    return canvas.toDataURL();
  } catch {
    return '';
  }
}

function webglTrait(): string {
  try {
    const canvas = document.createElement('canvas');
    const gl = (canvas.getContext('webgl') ?? canvas.getContext('experimental-webgl')) as WebGLRenderingContext | null;
    if (!gl) return '';
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const vendor = info ? gl.getParameter(info.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
    const renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    return `${vendor}|${renderer}|${gl.getParameter(gl.MAX_TEXTURE_SIZE)}`;
  } catch {
    return '';
  }
}

export async function computeDeviceSignal(): Promise<string> {
  try {
    const nav = navigator as Navigator & { deviceMemory?: number };
    const traits = [
      canvasTrait(),
      webglTrait(),
      `${screen.width}x${screen.height}x${screen.colorDepth}@${window.devicePixelRatio}`,
      Intl.DateTimeFormat().resolvedOptions().timeZone ?? '',
      (nav.languages ?? [nav.language]).join(','),
      String(nav.hardwareConcurrency ?? ''),
      String(nav.deviceMemory ?? ''),
      String(nav.maxTouchPoints ?? ''),
      nav.platform ?? '',
    ].join('\n');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(traits));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return `d1:${hex}`;
  } catch {
    return '';
  }
}
