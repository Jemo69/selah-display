// src/pages/ControlPanel.jsx

import React from 'react';
import useLyricsStore from '../context/LyricsStore';
import LiveChangesPanel from '../components/LiveChangesPanel';
import LyricDisplayApp from '../components/LyricDisplayApp';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('ControlPanel');

const ControlPanel = () => {
  const liveChangesEnabled = useLyricsStore((state) => state.liveChangesEnabled);
  logger.info('ControlPanel mounted');
  return (
    <div data-control-panel className="w-full h-full text-black font-grotesk">
      <LyricDisplayApp />
      {liveChangesEnabled && window.electronAPI && <LiveChangesPanel />}
    </div>
  );
};

export default ControlPanel;
