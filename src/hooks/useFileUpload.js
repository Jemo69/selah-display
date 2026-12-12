import { useCallback } from 'react';
import { createLogger } from '../utils/logger';
import { parseLyricsFileAsync } from '../utils/asyncLyricsParser';
import { useLyricsState } from './useStoreSelectors';
import useLyricsStore from '../context/LyricsStore';
import { useControlSocket } from '../context/ControlSocketProvider';
import useToast from './useToast';
import { detectArtistFromFilename } from '../utils/artistDetection';
import { parseChordProSource } from '../../shared/chords.js';

const log = createLogger('FileUpload');

const useFileUpload = () => {
  const { setLyrics, setRawLyricsContent, setChordChart, selectLine, setLyricsFileName, setSongMetadata, setLyricsTimestamps } = useLyricsState();
  const autoGroupLines = useLyricsStore((s) => s.autoGroupLines);
  const enableLyricSplitting = useLyricsStore((s) => s.enableLyricSplitting ?? true);
  const { emitLyricsLoad, socket } = useControlSocket();
  const { showToast } = useToast();

  const MAX_FILE_SIZE_MB = 2;
  const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

  const handleFileUpload = useCallback(async (file, additionalOptions = {}) => {
    try {
      if (!file) return false;
      log.debug('Processing file upload:', file.name);
      if (file.size > MAX_FILE_SIZE_BYTES) {
        showToast({ title: 'File too large', message: `Max ${MAX_FILE_SIZE_MB} MB allowed.`, variant: 'error' });
        return false;
      }

      const nameLower = (file.name || '').toLowerCase();
      const isTxt = nameLower.endsWith('.txt');
      const isLrc = nameLower.endsWith('.lrc');
      if (!isTxt && !isLrc) {
        showToast({ title: 'Unsupported file', message: 'Only .txt or .lrc files are supported.', variant: 'warn' });
        return false;
      }

      let sourceText = '';
      let sourceRead = false;
      try {
        sourceText = await file.text();
        sourceRead = true;
      } catch (err) {
        log.warn('Could not read source text before parsing:', err?.message || err);
      }

      const chordSource = isTxt ? parseChordProSource(sourceText) : { chart: null, lyricsText: sourceText };
      const chordChart = chordSource.chart?.sections?.length ? chordSource.chart : null;
      const parsed = await parseLyricsFileAsync(file, {
        fileType: isLrc ? 'lrc' : 'txt',
        ...additionalOptions,
        rawText: sourceRead ? chordSource.lyricsText : undefined,
        enableSplitting: additionalOptions.enableSplitting ?? enableLyricSplitting,
        enableNormalGrouping: autoGroupLines,
      });
      if (!parsed || !Array.isArray(parsed.processedLines)) {
        throw new Error('Invalid lyrics parse response');
      }

      setLyrics(parsed.processedLines);
      setChordChart(chordChart);
      setRawLyricsContent(sourceText || parsed.rawText);

      if (parsed.timestamps) {
        setLyricsTimestamps(parsed.timestamps);
      }

      selectLine(null);

      const baseName = file.name.replace(/\.(txt|lrc)$/i, '');
      const chordProTitle = (chordSource.metadata?.title || '').trim();
      const filePath = additionalOptions.filePath || file?.path || null;
      const store = useLyricsStore.getState();
      if (store.loadSong) {
        store.loadSong({
          title: baseName,
          fileName: baseName,
          rawText: sourceText || parsed.rawText,
          lines: parsed.processedLines,
          sections: parsed.sections,
          lineToSection: parsed.lineToSection,
          timestamps: parsed.timestamps,
          metadata: {
            title: (chordProTitle || detectArtistFromFilename(baseName).title || baseName),
            artists: detectArtistFromFilename(baseName).artist ? [detectArtistFromFilename(baseName).artist] : [],
            album: null,
            year: null,
            lyricLines: parsed.processedLines.length,
            origin: isLrc ? 'Local (.lrc)' : 'Local (.txt)',
            filePath,
          },
          selectedLine: null,
        });
      } else {
        setLyricsFileName(baseName);
        store.setContentMode('song');
      }

      const detected = detectArtistFromFilename(baseName);
      const metadata = {
        title: chordProTitle || detected.title || baseName,
        artists: detected.artist ? [detected.artist] : [],
        album: null,
        year: null,
        lyricLines: parsed.processedLines.length,
        origin: isLrc ? 'Local (.lrc)' : 'Local (.txt)',
        filePath
      };
      setSongMetadata(metadata);

      emitLyricsLoad(chordChart ? { lyrics: parsed.processedLines, chords: chordChart } : parsed.processedLines);

      if (socket && socket.connected) {
        socket.emit('fileNameUpdate', baseName);
        socket.emit('contentLoaded', { kind: 'song', fileName: baseName });

        if (parsed.timestamps) {
          socket.emit('lyricsTimestampsUpdate', parsed.timestamps);
        }
      }

      try {
        if (filePath && window?.electronAPI?.addRecentFile) {
          await window.electronAPI.addRecentFile(filePath);
        }
      } catch { }

      showToast({ title: 'File loaded', message: `${isLrc ? 'LRC' : 'Text'}: ${baseName}`, variant: 'success' });
      log.info('File loaded successfully:', baseName, `(${parsed.processedLines.length} lines)`);
      return true;
    } catch (err) {
      log.error('Failed to read lyrics file:', err);
      showToast({ title: 'Failed to load file', message: 'Please check the file and try again.', variant: 'error' });
      return false;
    }
  }, [setLyrics, setRawLyricsContent, setChordChart, selectLine, setLyricsFileName, setSongMetadata, setLyricsTimestamps, emitLyricsLoad, socket, showToast, autoGroupLines, enableLyricSplitting]);

  return handleFileUpload;
};

export default useFileUpload;
