import React, { useEffect, useState } from 'react';
import ProjectedOverlay from './ProjectedOverlay';

function Countdown({ label, endsAt }) {
  const [seconds, setSeconds] = useState(() => Math.max(0, Math.ceil((endsAt - Date.now()) / 1000)));
  useEffect(() => {
    const update = () => setSeconds(Math.max(0, Math.ceil((endsAt - Date.now()) / 1000)));
    update();
    const timer = setInterval(update, 250);
    return () => clearInterval(timer);
  }, [endsAt]);
  return (
    <div data-live-change-ready="true" className="pointer-events-none absolute right-6 top-6 z-30 rounded-xl bg-black/85 px-6 py-4 text-center text-white">
      <div className="text-xl">{label}</div>
      <div className="text-5xl font-bold tabular-nums">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
      </div>
    </div>
  );
}

export default function LiveChangeGraphic({ change }) {
  if (change?.patch.kind === 'overlay') {
    return <ProjectedOverlay html={change.patch.html} reportLoad />;
  }
  if (change?.patch.kind === 'countdown') {
    return <Countdown label={change.patch.label} endsAt={change.endsAt} />;
  }
  return null;
}
