import React from 'react';

const documentStart = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<style>body { margin: 0; color: white; }</style>`;

export default function ProjectedOverlay({ html, reportLoad = false }) {
  if (typeof html !== 'string' || !html || html.length > 64000) return null;

  return (
    <iframe
      title="Custom projection"
      sandbox=""
      srcDoc={documentStart + html}
      onLoad={reportLoad ? (event) => { event.currentTarget.dataset.liveChangeReady = 'true'; } : undefined}
      tabIndex={-1}
      className="pointer-events-none absolute inset-0 z-30 h-full w-full border-0"
    />
  );
}
