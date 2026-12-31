import LiveChangeGraphic from '../components/LiveChangeGraphic';
import { isPreviewOutput, useLiveChange } from '../hooks/useLiveChange';
import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { motion } from 'framer-motion';
import { useLyricsState, useOutputState, useOutputSettingsByKey, useSetlistState, usePerformanceSettings, useFreeNotesEnabled, useShowControlState, useTickerState } from '../hooks/useStoreSelectors';
import TickerOverlay from '../components/outputs/TickerOverlay';
import { resolveTickerForOutput } from '../../shared/showControl.js';
import useSocket from '../hooks/useSocket';
import { getLineOutputText } from '../utils/parseLyrics';
import { sanitizeOutputText } from '../utils/sanitizeOutput.js';
import { formatBibleReference } from '../utils/bibleReference';
import { logDebug, logError } from '../utils/logger';
import { createLogger } from '../utils/logger.js';
import { useCountdownDisplay, useWallClock } from '../utils/renderClock';
import { resolveBackendUrl } from '../utils/network';

const logger = createLogger('StageOutput');
import { calculateOptimalFontSize } from '../utils/maxLinesCalculator';
import { ChevronRight } from 'lucide-react';
import useLyricsStore, { defaultStageSettings } from '../context/LyricsStore';
import { ensureFontLoaded } from '../utils/fontLoader';
import MarkdownNoteRenderer from '../components/FreeNote/MarkdownNoteRenderer';
import ChordChartView from '../components/Stage/ChordChartView';
import CanvasMotionBackground from '../components/outputs/CanvasMotionBackground';
import { isMarkdownContent, calculateNoteBaseFontSize } from '../utils/freeNote';
import { isChordChart } from '../../shared/chords.js';
import ParallelBibleDisplay from '../components/Bible/ParallelBibleDisplay';
import { sanitizeParallelPayload, normalizeParallelLayout } from '../utils/bibleParallel.js';

const pulseAnimation = `
@keyframes pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.5; }
}
`;

if (typeof document !== 'undefined') {
    const style = document.createElement('style');
    style.textContent = pulseAnimation;
    document.head.appendChild(style);
}

const StageOutput = ({ outputKey = 'stage', displayName = 'Stage', preview, previewChange, previewState = 'LIVE' }) => {
    logger.info('StageOutput mounted', { outputKey, displayName });
    const [contentMode, setContentMode] = useState(preview?.mode || 'song');
    // Linked-translation companion for dual-translation parallel display.
    // Null = single-translation; every other path ignores it.
    const [parallelBible, setParallelBible] = useState(() => sanitizeParallelPayload(preview?.parallel));
    const { socket, isConnected, connectionStatus, isAuthenticated } = useSocket(outputKey, 'stage', !preview);
    const storedLyrics = useLyricsState();
    const { lyrics, selectedLine, lyricsFileName, bibleVersion, setLyrics, selectLine, chordChart, setChordChart } = preview
        ? { ...storedLyrics, lyrics: [preview.line], selectedLine: 0, lyricsFileName: preview.fileName, bibleVersion: preview.version, chordChart: null }
        : storedLyrics;
    const { isOutputOn, setIsOutputOn } = useOutputState();
    const { showState } = useShowControlState();
    const { tickerQueue, tickerActiveId } = useTickerState();
    const { settings, enabled: stageEnabled } = useOutputSettingsByKey(outputKey);
    const stageSettings = preview ? { ...defaultStageSettings, ...preview.settings } : settings;
    const previewMode = isPreviewOutput();
    const activeChange = useLiveChange(socket, outputKey, !preview && !previewMode && window === window.top,
        isOutputOn && stageEnabled && showState === 'LIVE');
    const liveChange = preview ? previewChange : activeChange;
    const { setlistFiles } = useSetlistState();
    const { settings: performanceSettings } = usePerformanceSettings();

    const stateRequestTimeoutRef = useRef(null);
    const pendingStateRequestRef = useRef(false);
    // Wall clock (missing-feature #05 timer fix): the visible clock renders
    // HH:MM only, so minute precision skips ~60x idle re-renders versus the
    // old unconditional per-second setState.
    const currentTime = useWallClock({ precision: 'minute' });
    const [currentMessageIndex, setCurrentMessageIndex] = useState(0);
    const [customMessages, setCustomMessages] = useState([]);
    const [timerState, setTimerState] = useState({ running: false, paused: false, endTime: null, remaining: null });
    const [upcomingSongUpdateTrigger, setUpcomingSongUpdateTrigger] = useState(0);
    const [isTimerWarning, setIsTimerWarning] = React.useState(false);

    useEffect(() => {
        const { transparentBackground: isTransparent } = stageSettings;
        const html = document.documentElement;
        const body = document.body;
        const root = document.getElementById('root');

        if (isTransparent) {
            html.classList.add('transparent-background');
            body.classList.add('transparent-background');
            root.classList.add('transparent-background');
        } else {
            html.classList.remove('transparent-background');
            body.classList.remove('transparent-background');
            root.classList.remove('transparent-background');
        }

        return () => {
            html.classList.remove('transparent-background');
            body.classList.remove('transparent-background');
            root.classList.remove('transparent-background');
        };
    }, [stageSettings]);

    const requestCurrentStateWithRetry = useCallback((retryCount = 0) => {
        const maxRetries = 3;

        if (retryCount === 0 && pendingStateRequestRef.current) {
            logDebug('Stage: Skipping state request - pending request in progress');
            return;
        }

        if (!socket || !socket.connected || !isAuthenticated) {
            if (retryCount === 0) {
                pendingStateRequestRef.current = false;
            }
            logDebug('Stage: Cannot request state - socket not connected or authenticated');
            return;
        }

        if (retryCount >= maxRetries) {
            pendingStateRequestRef.current = false;
            logError('Stage: Max retries reached for state request');
            return;
        }

        pendingStateRequestRef.current = true;
        logDebug(`Stage: Requesting current state (attempt ${retryCount + 1})`);
        socket.emit('requestCurrentState');

        if (stateRequestTimeoutRef.current) {
            clearTimeout(stateRequestTimeoutRef.current);
        }

        stateRequestTimeoutRef.current = setTimeout(() => {
            pendingStateRequestRef.current = false;
            logDebug(`Stage: State request timeout (attempt ${retryCount + 1}), retrying...`);
            requestCurrentStateWithRetry(retryCount + 1);
        }, 3000);
    }, [socket, isAuthenticated]);

    useEffect(() => {
        if (!socket) return;

        const handleCurrentState = (state) => {
            logDebug('Stage: Received current state:', state);

            if (stateRequestTimeoutRef.current) {
                clearTimeout(stateRequestTimeoutRef.current);
                stateRequestTimeoutRef.current = null;
            }
            pendingStateRequestRef.current = false;

            if (state.contentMode) setContentMode(state.contentMode);
            // Late-join parallel companion (server currentState.bibleParallel).
            if (Object.prototype.hasOwnProperty.call(state, 'bibleParallel')) {
                setParallelBible(sanitizeParallelPayload(state.bibleParallel));
            } else if (state.contentMode && state.contentMode !== 'bible') {
                setParallelBible(null);
            }
            if (state.lyrics) setLyrics(state.lyrics);
            try {
                setChordChart(state.chords && typeof state.chords === 'object' ? state.chords : null);
            } catch {}
            if (state.selectedLine !== undefined) selectLine(state.selectedLine);
            if (state.stageSettings) useLyricsStore.getState().updateOutputSettings('stage', state.stageSettings);
            if (typeof state.isOutputOn === 'boolean') setIsOutputOn(state.isOutputOn);
            if (typeof state.lyricsFileName === 'string') useLyricsStore.getState().setLyricsFileName(state.lyricsFileName);
        };

        const handleLineUpdate = ({ index }) => {
            logDebug('Stage: Received line update:', index);
            selectLine(index);
        };

        const handleLyricsLoad = (newLyrics) => {
            logDebug('Stage: Received lyrics load:', newLyrics?.length, 'lines');
            setContentMode('song');
            setParallelBible(null);
            if (Array.isArray(newLyrics)) {
                setLyrics(newLyrics);
            } else if (Array.isArray(newLyrics?.lyrics)) {
                setLyrics(newLyrics.lyrics);
                try {
                    setChordChart(newLyrics.chords && typeof newLyrics.chords === 'object' ? newLyrics.chords : null);
                } catch {}
            }
            // Content arrival is not presentation — only an explicit
            // lineUpdate may render a slide here. See useSocketEvents.
            selectLine(null);
            useLyricsStore.getState().setLyricsFileName('');
        };

        const handleChordChartLoaded = (chart) => {
            setChordChart(chart);
        };

        const handleBibleVerse = (payload) => {
            logDebug('Stage: Received bibleVerseLoaded:', payload?.reference);
            setContentMode('bible');
            setParallelBible(sanitizeParallelPayload(payload?.secondary));
            try { setChordChart(null); } catch {}
            try {
                if (Array.isArray(payload?.slides) && payload.slides.length > 0 && payload.reference) {
                    const lines = payload.slides.map((t) => `${t}\n\n${payload.reference}`.trim());
                    setLyrics(lines);
                    selectLine(Number.isInteger(payload.slideIndex) ? payload.slideIndex : 0);
                    useLyricsStore.getState().setLyricsFileName(payload.reference);
                } else if (payload?.reference) {
                    useLyricsStore.getState().setLyricsFileName(payload.reference);
                    if (Number.isInteger(payload.slideIndex)) selectLine(payload.slideIndex);
                }
            } catch {}
        };

        const handleFreeNote = (payload) => {
            logDebug('Stage: Received freeNoteLoaded:', payload?.title);
            setContentMode('freenote');
            setParallelBible(null);
            try { setChordChart(null); } catch {}
            try {
                const rawSlides = Array.isArray(payload?.slides) && payload.slides.length > 0
                    ? payload.slides
                    : (Array.isArray(payload?.lines) && payload.lines.length > 0 ? payload.lines : [payload?.rawText || '']);
                const slides = rawSlides.map((s) => String(s ?? '')).filter((s) => s.trim().length > 0);
                if (slides.length > 0) {
                    setLyrics(slides);
                    const idx = Number.isInteger(payload?.slideIndex)
                        ? payload.slideIndex
                        : (Number.isInteger(payload?.selectedLine) ? payload.selectedLine : 0);
                    selectLine(Math.max(0, Math.min(idx, slides.length - 1)));
                    useLyricsStore.getState().setLyricsFileName(payload?.title || 'Free Note');
                }
            } catch {}
        };

        const handleContentModeUpdate = (payload) => {
            const mode = typeof payload === 'string' ? payload : payload?.mode;
            if (mode) setContentMode(mode);
        };

        const handleFileNameUpdate = (fileName) => {
            logDebug('Stage: Received filename update:', fileName);
            useLyricsStore.getState().setLyricsFileName(fileName);
        };

        const handleStyleUpdate = (data) => {
            logDebug('Stage: Received style update:', data);
            if (data && data.output === outputKey && data.settings) {
                useLyricsStore.getState().updateOutputSettings(outputKey, data.settings);
            }
        };

        socket.on('currentState', handleCurrentState);
        socket.on('periodicStateSync', handleCurrentState);
        socket.on('lineUpdate', handleLineUpdate);
        socket.on('lyricsLoad', handleLyricsLoad);
        socket.on('chordChartLoaded', handleChordChartLoaded);
        socket.on('bibleVerseLoaded', handleBibleVerse);
        socket.on('freeNoteLoaded', handleFreeNote);
        socket.on('contentModeUpdate', handleContentModeUpdate);
        socket.on('fileNameUpdate', handleFileNameUpdate);
        socket.on('styleUpdate', handleStyleUpdate);

        if (socket.connected) {
            setTimeout(() => requestCurrentStateWithRetry(0), 100);
        }

        return () => {
            if (stateRequestTimeoutRef.current) {
                clearTimeout(stateRequestTimeoutRef.current);
            }
            pendingStateRequestRef.current = false;
            socket.off('currentState', handleCurrentState);
            socket.off('periodicStateSync', handleCurrentState);
            socket.off('lineUpdate', handleLineUpdate);
            socket.off('lyricsLoad', handleLyricsLoad);
            socket.off('chordChartLoaded', handleChordChartLoaded);
            socket.off('bibleVerseLoaded', handleBibleVerse);
            socket.off('freeNoteLoaded', handleFreeNote);
            socket.off('contentModeUpdate', handleContentModeUpdate);
            socket.off('fileNameUpdate', handleFileNameUpdate);
            socket.off('styleUpdate', handleStyleUpdate);
        };

    }, [socket, requestCurrentStateWithRetry, setLyrics, selectLine, setIsOutputOn, setChordChart]);

    useEffect(() => {
        const handleStageTimerUpdate = (event) => {
            const detail = event.detail;
            logDebug('Stage: Received timer update via custom event:', detail);

            if (detail && detail.type === 'upcomingSongUpdate') {
                logDebug('Stage: Processing upcoming song update:', detail);

                if (detail.customName !== undefined) {
                    sessionStorage.setItem('stage_custom_upcoming_song_name', detail.customName);
                }

                setUpcomingSongUpdateTrigger(prev => prev + 1);
            } else {
                setTimerState(detail);
            }
        };

        const handleStageMessagesUpdate = (event) => {
            logDebug('Stage: Received messages update via custom event:', event.detail);
            setCustomMessages(event.detail || []);
        };

        const handleUpcomingSongUpdate = (event) => {
            logDebug('Stage: Received upcoming song update via custom event:', event.detail);

            if (event.detail && event.detail.customName !== undefined) {
                sessionStorage.setItem('stage_custom_upcoming_song_name', event.detail.customName);
            }

            setUpcomingSongUpdateTrigger(prev => prev + 1);
        };

        window.addEventListener('stage-timer-update', handleStageTimerUpdate);
        window.addEventListener('stage-messages-update', handleStageMessagesUpdate);
        window.addEventListener('stage-upcoming-song-update', handleUpcomingSongUpdate);

        return () => {
            window.removeEventListener('stage-timer-update', handleStageTimerUpdate);
            window.removeEventListener('stage-messages-update', handleStageMessagesUpdate);
            window.removeEventListener('stage-upcoming-song-update', handleUpcomingSongUpdate);
        };
    }, []);

    useEffect(() => {
        logDebug(`Stage connection status: ${connectionStatus}`);

        if (connectionStatus === 'connected' && socket) {
            setTimeout(() => requestCurrentStateWithRetry(0), 200);
        }
    }, [connectionStatus, socket, requestCurrentStateWithRetry]);

    useEffect(() => {
        if (!isConnected) return;
        const recoveryInterval = setInterval(() => {
            if (socket?.connected) {
                requestCurrentStateWithRetry(0);
            }
        }, performanceSettings.lowPowerMode ? 10 * 60 * 1000 : 5 * 60 * 1000);

        return () => clearInterval(recoveryInterval);
    }, [isConnected, socket, requestCurrentStateWithRetry, performanceSettings.lowPowerMode]);

    const {
        fontStyle = 'Bebas Neue',
        backgroundColor = '#000000',
        transparentBackground = false,
        fullScreenBackgroundType = 'color',
        fullScreenBackgroundColor = '#000000',
        fullScreenBackgroundMedia = null,
        fullScreenBackgroundMotionPreset = 'amber-drift',
        fullScreenBackgroundMotionDim = 0.65,
        alwaysShowBackground = false,
        showOffScreenImage = false,
        offScreenMedia = null,

        liveFontSize = 120,
        liveColor = '#FFFFFF',
        liveBold = true,
        liveItalic = false,
        liveUnderline = false,
        liveAllCaps = false,
        liveAlign = 'left',

        nextFontSize = 72,
        nextColor = '#808080',
        nextBold = false,
        nextItalic = false,
        nextUnderline = false,
        nextAllCaps = false,
        nextAlign = 'left',
        showNextArrow = true,
        nextArrowColor = '#FFA500',

        prevFontSize = 28,
        prevColor = '#404040',
        prevBold = false,
        prevItalic = false,
        prevUnderline = false,
        prevAllCaps = false,
        prevAlign = 'left',

        currentSongColor = '#FFFFFF',
        currentSongSize = 24,
        topBarAlignment = 'left',
        showTopBar = true,
        upcomingSongColor = '#808080',
        upcomingSongSize = 18,

        showTime = true,
        messageScrollSpeed = 3000,
        bottomBarColor = '#FFFFFF',
        bottomBarSize = 20,

        translationLineColor = '#FBBF24',
        bibleReferencePosition = 'bottom-center',
        bibleReferenceSize = 28,
        showBibleVersion = true,

        maxLinesEnabled = false,
        fitWidthPercent = 90,
        fitHeightPercent = 90,
        minFontSize = 24,
        maxFontSize = 100,

        transitionAnimation = 'slide',
        transitionSpeed = 300,

        upcomingSongMode = 'automatic',
        upcomingSongFullScreen = false,
        timerFullScreen = false,
        customMessagesFullScreen = false,
        showUpcomingSong = false,
        showNextLine = true,
        showPrevLine = true,
        showChordChart = true,
        chordTranspose = 0,
        chordNotation = 'letters',
    } = stageSettings;

    const shouldAnimate = !performanceSettings.lowPowerMode && transitionAnimation !== 'none';
    const gpuEffectsOff = performanceSettings.gpuEffects === false;

    useEffect(() => {
        ensureFontLoaded(stageSettings.fontStyle).catch(() => { });
    }, [stageSettings.fontStyle]);

    useEffect(() => {
        if (customMessages.length <= 1) return;

        const interval = setInterval(() => {
            setCurrentMessageIndex((prev) => (prev + 1) % customMessages.length);
        }, messageScrollSpeed);

        return () => clearInterval(interval);
    }, [customMessages, messageScrollSpeed]);

    // Countdown display (missing-feature #05 timer fix): single
    // boundary-aligned timeout chain on primitive inputs. Replaces the old
    // per-second setInterval that depended on the whole timerState object
    // (torn down + rebuilt on every socket emit) and kept firing setState
    // every second forever after expiry.
    const { display: timerDisplay, isWarning: timerIsWarning } = useCountdownDisplay({
        running: timerState.running,
        paused: timerState.paused,
        endTime: timerState.endTime,
        frozenRemaining: timerState.remaining || null,
    });

    useEffect(() => {
        setIsTimerWarning(timerIsWarning);
    }, [timerIsWarning]);

    const [adjustedFontSize, setAdjustedFontSize] = useState(null);
    const [autoScaleBounds, setAutoScaleBounds] = useState({ width: null, height: null });
    const textContainerRef = useRef(null);
    const mainContentRef = useRef(null);

    const getLineText = (index) => {
        if (index < 0 || index >= lyrics.length) return '';
        return getLineOutputText(lyrics[index]) || '';
    };

    const extractBibleVerseParts = (fullText, referenceText) => {
        if (!fullText || !referenceText) {
            return { body: fullText || '', reference: '' };
        }

        const normalized = String(fullText).trimEnd();
        const referenceSuffix = `\n\n${referenceText}`;

        if (normalized.endsWith(referenceSuffix)) {
            return {
                body: normalized.slice(0, -referenceSuffix.length),
                reference: referenceText,
            };
        }

        return { body: fullText, reference: '' };
    };

    const formatTime = (date) => {
        return date.toLocaleTimeString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        });
    };

    const renderLineContent = (text, color, fontSize, lineType = 'live') => {

        const getEmphasisStyles = () => {
            const styles = {};

            const boldValue = lineType === 'live'
                ? liveBold
                : lineType === 'next'
                    ? nextBold
                    : prevBold;
            styles.fontWeight = boldValue ? 'bold' : 'normal';

            if (lineType === 'live') {
                if (liveItalic) styles.fontStyle = 'italic';
                if (liveUnderline) styles.textDecoration = 'underline';
            } else if (lineType === 'next') {
                if (nextItalic) styles.fontStyle = 'italic';
                if (nextUnderline) styles.textDecoration = 'underline';
            } else if (lineType === 'prev') {
                if (prevItalic) styles.fontStyle = 'italic';
                if (prevUnderline) styles.textDecoration = 'underline';
            }

            return styles;
        };

        const shouldApplyAllCaps = () => {
            if (lineType === 'live') return liveAllCaps;
            if (lineType === 'next') return nextAllCaps;
            if (lineType === 'prev') return prevAllCaps;
            return false;
        };

        const emphasisStyles = getEmphasisStyles();
        const applyAllCaps = shouldApplyAllCaps();

        if (isNoteMode && lineType === 'live') {
            return (
                <MarkdownNoteRenderer
                    content={text}
                    baseFontSize={stageNoteBaseFontSize}
                    fontColor={color}
                    textAlign={liveAlign}
                    fontStyle={fontStyle}
                    bold={liveBold}
                    italic={liveItalic}
                    underline={liveUnderline}
                    allCaps={applyAllCaps}
                    isStage={true}
                />
            );
        }

        if (text.includes('\n')) {
            const lines = text.split('\n');

            const lineIndex = lineType === 'live' ? currentLine :
                lineType === 'next' ? currentLine + 1 :
                    currentLine - 1;
            const lineObj = (lineIndex >= 0 && lineIndex < lyrics.length) ? lyrics[lineIndex] : null;
            const isTranslationGroup = lineObj?.type === 'group' && lines.length === 2;

            return (
                <div style={{ lineHeight: 1.05 }}>
                    {lines.map((lineText, index) => {
                        const isTranslationLine = isTranslationGroup && index > 0;
                        const lineDisplayText = isTranslationLine
                            ? lineText.replace(/^[\[({<]|[\])}>\s]*$/g, '').trim()
                            : lineText;

                        const displayText = applyAllCaps ? lineDisplayText.toUpperCase() : lineDisplayText;

                        const shouldUseTranslationColor = isTranslationLine && lineType === 'live';

                        return (
                            <div
                                key={index}
                                style={{
                                    color: shouldUseTranslationColor ? (translationLineColor || '#FBBF24') : color,
                                    fontSize: isTranslationLine ? `${fontSize * 0.8}px` : `${fontSize}px`,
                                    lineHeight: 1.05,
                                    ...(index === 0 ? emphasisStyles : { fontWeight: emphasisStyles.fontWeight }),
                                }}
                            >
                                {displayText}
                            </div>
                        );
                    })}
                </div>
            );
        }

        const displayText = applyAllCaps ? text.toUpperCase() : text;
        return displayText;
    };

    const [scaleFactor, setScaleFactor] = useState(1);

    useEffect(() => {
        const updateScale = () => {
            const width = window.innerWidth;
            if (width < 640) {

                setScaleFactor(0.5);
            } else if (width < 1024) {

                setScaleFactor(0.7);
            } else {

                setScaleFactor(1);
            }
        };

        updateScale();
        window.addEventListener('resize', updateScale);
        return () => window.removeEventListener('resize', updateScale);
    }, []);

    const responsiveLiveFontSize = liveFontSize * scaleFactor;
    const responsiveNextFontSize = nextFontSize * scaleFactor;
    const responsivePrevFontSize = prevFontSize * scaleFactor;
    const responsiveCurrentSongSize = currentSongSize * scaleFactor;
    const responsiveUpcomingSongSize = upcomingSongSize * scaleFactor;
    const responsiveBottomBarSize = bottomBarSize * scaleFactor;

    const currentLine = selectedLine !== null && selectedLine !== undefined ? selectedLine : null;
    const currentLineText = getLineText(currentLine);
    // Explicit show-control machine (feature #18): stage mirrors the room —
    // CLEAR hides lines but keeps the stage readable chrome, BLACKOUT is full
    // black, LOGO is the house slide.
    const activeShowState = String((preview ? previewState : showState) || 'LIVE').toUpperCase();
    const isStageBlackout = activeShowState === 'BLACKOUT';
    const isStageLogo = activeShowState === 'LOGO';
    const isStageCleared = activeShowState === 'CLEAR';
    const { enabled: freeNotesEnabled } = useFreeNotesEnabled();
    const isNoteMode = freeNotesEnabled && (contentMode === 'freenote' || isMarkdownContent(currentLineText));
    const parsedBodyMemo = useMemo(() => (isNoteMode
      ? { body: currentLineText, reference: '' }
      : extractBibleVerseParts(currentLineText, lyricsFileName)), [isNoteMode, currentLineText, lyricsFileName]);
    const { body: parsedBody, reference: parsedReference } = parsedBodyMemo;
    // #12 output-sanitization boundary (see RegularOutput): identity for
    // legitimate content, strips control chars from untrusted input.
    const stageDisplayLine = useMemo(() => sanitizeOutputText(isNoteMode ? currentLineText : parsedBody), [isNoteMode, currentLineText, parsedBody]);
    const bibleReferenceTextMemo = useMemo(() => sanitizeOutputText(isNoteMode ? '' : parsedReference), [isNoteMode, parsedReference]);
    const bibleReferenceText = bibleReferenceTextMemo;
    const bibleReferenceDisplay = useMemo(() => (showBibleVersion ? formatBibleReference(bibleReferenceText, bibleVersion) : bibleReferenceText), [showBibleVersion, bibleReferenceText, bibleVersion]);
    const isCurrentLineLong = stageDisplayLine.length > 65;
    const isVisible = Boolean((preview || (isOutputOn && stageEnabled)) && currentLine !== null && lyrics.length > 0 && !isStageBlackout && !isStageLogo && !isStageCleared);
    const showWaitingForLyrics = Boolean(stageSettings.showWaitingForLyrics) && !isStageBlackout && !isStageLogo;
    const activeTicker = !isStageBlackout && !isStageLogo ? resolveTickerForOutput(tickerQueue, tickerActiveId, outputKey) : null;

    const stageNoteBaseFontSize = useMemo(() => {
        if (!isNoteMode) return responsiveLiveFontSize;
        return calculateNoteBaseFontSize(stageDisplayLine, {
            containerHeight: autoScaleBounds.height || null,
            targetFontSize: Math.round(responsiveLiveFontSize * 0.7),
            minFontSize: 24,
            maxFontSize: 120,
        });
    }, [isNoteMode, stageDisplayLine, responsiveLiveFontSize, autoScaleBounds.height]);

    const shouldShowWaiting = !isVisible && showWaitingForLyrics;

    // Stage-only current chord line: shown when the loaded song carries chord
    // data and the operator enabled the chord-line view. Lyric-only songs keep
    // the exact stage layout they always had.
    const lyricsSections = useLyricsStore((s) => s.lyricsSections);
    const showChordChartView = Boolean(
        (showChordChart ?? true)
        && isChordChart(chordChart)
        && chordChart.sections.length > 0
        && contentMode === 'song'
        && isVisible
    );

    const transposeStorageKey = `stage_chord_transpose::${outputKey}::${lyricsFileName || 'none'}`;
    const [stageTranspose, setStageTranspose] = useState(0);
    useEffect(() => {
        // Seed: operator default from control-panel settings, overridden by
        // this music stand's own per-song choice when one was saved.
        let seed = Number.isFinite(Number(chordTranspose)) ? Number(chordTranspose) : 0;
        try {
            const saved = sessionStorage.getItem(transposeStorageKey);
            if (saved !== null && saved !== '') {
                const parsed = parseInt(saved, 10);
                if (Number.isFinite(parsed)) seed = parsed;
            }
        } catch {}
        setStageTranspose(Math.max(-11, Math.min(11, seed)));
    }, [transposeStorageKey, chordTranspose]);

    const handleStageTranspose = useCallback((next) => {
        const clamped = Math.max(-11, Math.min(11, Number.isFinite(Number(next)) ? Number(next) : 0));
        setStageTranspose(clamped);
        try {
            sessionStorage.setItem(transposeStorageKey, String(clamped));
        } catch {}
    }, [transposeStorageKey]);

    const activeChordSectionLabel = useMemo(() => {
        if (!Array.isArray(lyricsSections) || currentLine === null || currentLine === undefined) return '';
        const match = lyricsSections.find((section) => (
            section
            && Number.isInteger(section.startLine)
            && Number.isInteger(section.endLine)
            && currentLine >= section.startLine
            && currentLine <= section.endLine
        ));
        return match?.label || '';
    }, [lyricsSections, currentLine]);

    const chordBaseFontSize = Math.max(18, Math.round((adjustedFontSize ?? responsiveLiveFontSize) * 0.42));

    const processDisplayText = (text) => {
        return liveAllCaps ? text.toUpperCase() : text;
    };

    useEffect(() => {
        if (!maxLinesEnabled || !isVisible) return;

        const node = mainContentRef.current;
        if (!node || typeof ResizeObserver === 'undefined') return;

        let frameId = null;
        const updateBounds = () => {
            if (frameId) cancelAnimationFrame(frameId);
            frameId = requestAnimationFrame(() => {
                setAutoScaleBounds({
                    width: node.clientWidth || null,
                    height: node.clientHeight || null,
                });
            });
        };

        updateBounds();
        const observer = new ResizeObserver(updateBounds);
        observer.observe(node);

        return () => {
            if (frameId) cancelAnimationFrame(frameId);
            observer.disconnect();
        };
    }, [maxLinesEnabled, isVisible]);

    useEffect(() => {
        if (!maxLinesEnabled || isNoteMode) {
            if (adjustedFontSize !== null) {
                setAdjustedFontSize(null);
            }
            return;
        }

        const lineText = stageDisplayLine;
        if (!lineText || !isVisible) {
            return;
        }

        let cancelled = false;
        let rafId = null;

        const calculate = () => {
            const currentLineObj = currentLine >= 0 && currentLine < lyrics.length ? lyrics[currentLine] : null;
            const lineCount = lineText.split('\n').length;
            const lineScales = currentLineObj?.type === 'group' && lineCount === 2 ? [1, 0.8] : null;
            const result = calculateOptimalFontSize({
                text: lineText,
                fontSize: responsiveLiveFontSize,
                fitWidthPercent,
                fitHeightPercent,
                minFontSize,
                maxFontSize,
                fontStyle,
                bold: liveBold,
                italic: liveItalic,
                horizontalMarginRem: 2,
                verticalMarginRem: 0,
                processDisplayText,
                currentAdjustedSize: adjustedFontSize,
                maxLinesEnabled,
                containerWidth: autoScaleBounds.width,
                containerHeight: autoScaleBounds.height,
                lineScales,
            });

            if (cancelled) return;

            const safeAdjusted = (result.adjustedSize === null)
                ? null
                : (Number.isFinite(result.adjustedSize) && result.adjustedSize > 0 ? result.adjustedSize : null);

            setAdjustedFontSize((previousSize) => {
                if (previousSize !== null && safeAdjusted !== null && Math.abs(previousSize - safeAdjusted) < 2) {
                    return previousSize;
                }
                return safeAdjusted;
            });
        };

        const scheduleCalculate = () => {
            rafId = requestAnimationFrame(calculate);
        };

        if (document.fonts?.ready) {
            document.fonts.ready.then(() => {
                if (!cancelled) scheduleCalculate();
            });
        } else {
            scheduleCalculate();
        }

        return () => {
            cancelled = true;
            if (rafId) cancelAnimationFrame(rafId);
        };
    }, [
        maxLinesEnabled,
        currentLine,
        stageDisplayLine,
        responsiveLiveFontSize,
        fitWidthPercent,
        fitHeightPercent,
        minFontSize,
        maxFontSize,
        fontStyle,
        liveBold,
        liveItalic,
        liveAllCaps,
        isVisible,
        autoScaleBounds.width,
        autoScaleBounds.height,
        lyrics,
        isNoteMode,
    ]);


    const getUpcomingSongName = useCallback(() => {

        if (upcomingSongMode === 'custom') {
            const customName = sessionStorage.getItem('stage_custom_upcoming_song_name');
            if (customName && customName.trim()) {
                return customName.trim();
            }
        }

        if (!setlistFiles || setlistFiles.length === 0) {
            return 'Not Available';
        }

        if (!lyricsFileName) {
            return 'Not Available';
        }

        const currentIndex = setlistFiles.findIndex(
            (file) => file.displayName === lyricsFileName || file.originalName === lyricsFileName
        );

        if (currentIndex === -1) {
            return 'Not Available';
        }

        const nextIndex = (currentIndex + 1) % setlistFiles.length;
        const nextSong = setlistFiles[nextIndex];

        return nextSong.displayName || nextSong.originalName || 'Not Available';
    }, [setlistFiles, lyricsFileName, upcomingSongMode, upcomingSongUpdateTrigger]);

    const upcomingSong = `Upcoming Song: ${getUpcomingSongName()}`;
    const currentMessage = customMessages.length > 0 ? customMessages[currentMessageIndex] : null;

    const topBarAlignmentMap = {
        left: { alignItems: 'flex-start', textAlign: 'left' },
        center: { alignItems: 'center', textAlign: 'center' },
        right: { alignItems: 'flex-end', textAlign: 'right' },
    };
    const resolvedTopBarAlignment = topBarAlignmentMap[topBarAlignment] || topBarAlignmentMap.left;

    const shouldShowPrevLine = showPrevLine && currentLine > 0 && !isCurrentLineLong;


    const getBibleReferenceOverlayStyle = () => {
        switch (bibleReferencePosition) {
            case 'top-left':
                return { top: '2rem', left: '2rem', textAlign: 'left' };
            case 'top-right':
                return { top: '2rem', right: '2rem', textAlign: 'right' };
            case 'top-center':
                return { top: '2rem', left: '50%', transform: 'translateX(-50%)', textAlign: 'center' };
            case 'left':
                return { top: '50%', left: '2rem', transform: 'translateY(-50%)', textAlign: 'left' };
            case 'bottom-right':
                return { bottom: '2rem', right: '2rem', textAlign: 'right' };
            case 'bottom-left':
                return { bottom: '2rem', left: '2rem', textAlign: 'left' };
            case 'bottom-center':
            default:
                return { bottom: '2rem', left: '50%', transform: 'translateX(-50%)', textAlign: 'center' };
        }
    };

    const getTextAlign = (align) => {
        if (align === 'left') return 'left';
        if (align === 'right') return 'right';
        return 'center';
    };

    const getJustifyContent = (align) => {
        if (align === 'left') return 'flex-start';
        if (align === 'right') return 'flex-end';
        return 'center';
    };

    const prevLineRef = useRef(currentLine);

    useEffect(() => {
        prevLineRef.current = currentLine;
    }, [currentLine]);

    const shouldShowFullScreenBackground = fullScreenBackgroundType === 'media' &&
        (fullScreenBackgroundMedia?.url || fullScreenBackgroundMedia?.dataUrl);
    const effectiveBackgroundColor = transparentBackground
        ? 'transparent'
        : ((fullScreenBackgroundType === 'color' || fullScreenBackgroundType === 'motion') ? fullScreenBackgroundColor : backgroundColor);

    const getBackgroundMediaUrl = () => {
        if (!fullScreenBackgroundMedia) return null;
        if (fullScreenBackgroundMedia.dataUrl) return fullScreenBackgroundMedia.dataUrl;
        if (fullScreenBackgroundMedia.url) {
            if (fullScreenBackgroundMedia.bundled) {
                return fullScreenBackgroundMedia.url;
            }
            return resolveBackendUrl(fullScreenBackgroundMedia.url);
        }
        return null;
    };

    const backgroundMediaUrl = getBackgroundMediaUrl();
    const isVideoBackground = fullScreenBackgroundMedia?.mimeType?.startsWith('video/') ||
        (typeof fullScreenBackgroundMedia?.url === 'string' && /\.(mp4|webm|ogg|m4v|mov)$/i.test(fullScreenBackgroundMedia.url));

    // Show fullscreen background when: output is ON, OR alwaysShowBackground is enabled.
    // CLEAR keeps the background visible (lyrics hidden, background only).
    const showFullscreenBg = shouldShowFullScreenBackground && backgroundMediaUrl && (isOutputOn || alwaysShowBackground || isStageCleared);

    // Generative motion background (feature #08): offline canvas layer with
    // its own dim guard. Lyrics render above it; animation pauses to a static
    // frame under Low Power / GPU-off / reduced-motion.
    const isMotionBackgroundType = fullScreenBackgroundType === 'motion';
    const showMotionBg = isMotionBackgroundType && (isOutputOn || alwaysShowBackground || isStageCleared);

    // Off-screen image logic - only show when output is OFF and off-screen image is enabled.
    // Never over BLACKOUT (full black) or LOGO (house slide covers the surface).
    const shouldShowOffScreenImage = showOffScreenImage && !isOutputOn && !isStageBlackout && !isStageLogo && offScreenMedia &&
        (offScreenMedia.url || offScreenMedia.dataUrl);
    const offScreenMediaUrl = (() => {
        if (!offScreenMedia) return null;
        if (offScreenMedia.dataUrl) return offScreenMedia.dataUrl;
        if (offScreenMedia.url) {
            if (offScreenMedia.bundled) {
                return offScreenMedia.url;
            }
            return resolveBackendUrl(offScreenMedia.url);
        }
        return null;
    })();
    const isOffScreenVideo = offScreenMedia?.mimeType?.startsWith('video/') ||
        (typeof offScreenMedia?.url === 'string' && /\.(mp4|webm|ogg|m4v|mov)$/i.test(offScreenMedia.url));

    return (
        <div
            className="relative w-screen h-screen overflow-hidden flex flex-col"
            data-show-state={activeShowState}
            style={{
                backgroundColor: effectiveBackgroundColor,
                fontFamily: fontStyle,
            }}
        >
            {(preview || (isOutputOn && stageEnabled)) && activeShowState === 'LIVE' && (
                <LiveChangeGraphic key={liveChange?.id} change={liveChange} />
            )}
            {isStageBlackout && (
                <div data-testid="show-blackout" className="absolute inset-0 z-40 bg-black" aria-label="Blackout" />
            )}
            {isStageLogo && (
                <div data-testid="show-logo" className="absolute inset-0 z-40 flex flex-col items-center justify-center gap-6 bg-black" aria-label="House slide">
                    <img src="/Selah-icon.png" alt="Selah logo" className="h-32 w-32 object-contain" />
                    <p className="text-4xl font-bold tracking-wide text-white">Selah</p>
                    <p className="text-lg uppercase tracking-[0.3em] text-gray-400">{displayName}</p>
                </div>
            )}
            {/* Fullscreen Background Media (image or video) */}
            {showFullscreenBg && (
                <div className="absolute inset-0 z-0">
                    {isVideoBackground ? (
                        <video
                            src={backgroundMediaUrl}
                            autoPlay
                            loop
                            muted
                            playsInline
                            className="w-full h-full object-cover"
                        />
                    ) : (
                        <img
                            src={backgroundMediaUrl}
                            alt=""
                            className="w-full h-full object-cover"
                        />
                    )}
                </div>
            )}

            {/* Generative motion background (offline canvas, dim-guarded) */}
            {showMotionBg && (
                <div className="absolute inset-0 z-0">
                    <CanvasMotionBackground
                        presetId={fullScreenBackgroundMotionPreset}
                        dim={fullScreenBackgroundMotionDim}
                        paused={performanceSettings.lowPowerMode === true}
                        performanceSettings={performanceSettings}
                    />
                </div>
            )}

            {/* Off-Screen Image (shown when output is toggled off) */}
            {shouldShowOffScreenImage && offScreenMediaUrl && (
                <div className="absolute inset-0 z-0">
                    {isOffScreenVideo ? (
                        <video
                            src={offScreenMediaUrl}
                            autoPlay
                            loop
                            muted
                            playsInline
                            className="w-full h-full object-cover"
                        />
                    ) : (
                        <img
                            src={offScreenMediaUrl}
                            alt=""
                            className="w-full h-full object-cover"
                        />
                    )}
                </div>
            )}

            {/* Top Bar - Song Names (hidden when off-screen image is showing) */}
            {showTopBar && !shouldShowOffScreenImage && (
                <div className="relative z-10 flex-shrink-0 px-8 sm:px-12 md:px-16 py-6 sm:py-8">
                    <div
                        className="flex flex-col gap-2 w-full"
                        style={{
                            alignItems: resolvedTopBarAlignment.alignItems,
                            textAlign: resolvedTopBarAlignment.textAlign,
                        }}
                    >
                        <div
                            className="leading-none"
                            style={{
                                fontSize: `${responsiveCurrentSongSize}px`,
                                color: currentSongColor,
                                fontWeight: 'bold',
                                textAlign: resolvedTopBarAlignment.textAlign,
                            }}
                        >
                            {lyricsFileName || 'No song loaded'}
                        </div>
                        {showUpcomingSong && (
                            <div
                                className="leading-none"
                                style={{
                                    fontSize: `${responsiveUpcomingSongSize}px`,
                                    color: upcomingSongColor,
                                    textAlign: resolvedTopBarAlignment.textAlign,
                                }}
                            >
                                {upcomingSong}
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* Main Content (hidden when off-screen image is showing) */}
            {!shouldShowOffScreenImage && (
            <div ref={mainContentRef} className="relative z-10 flex-1 overflow-hidden">
                {showUpcomingSong && upcomingSongFullScreen ? (
                    <div className="absolute inset-0 flex flex-col items-center justify-center px-8 sm:px-12 md:px-16">
                        <div className="w-full flex flex-col items-center justify-center gap-8">
                            {/* "Upcoming Song" Label */}
                            <div
                                className="leading-none font-bold"
                                style={{
                                    fontSize: `${responsiveUpcomingSongSize * 2.5}px`,
                                    color: '#FFA500',
                                    textAlign: 'center',
                                    opacity: 1,
                                }}
                            >
                                Upcoming Song:
                            </div>

                            {/* Song Name */}
                            <div
                                className="leading-none font-bold w-full"
                                style={{
                                    fontSize: `${responsiveLiveFontSize * 1.5}px`,
                                    color: '#FFFFFF',
                                    textAlign: 'center',
                                    wordBreak: 'break-word',
                                    hyphens: 'auto',
                                    opacity: 1,
                                }}
                            >
                                {getUpcomingSongName()}
                            </div>
                        </div>
                    </div>
                ) : timerFullScreen && timerDisplay ? (
                    <div className="absolute inset-0 flex flex-col items-center justify-center px-8 sm:px-12 md:px-16">
                        <div className="w-full flex flex-col items-center justify-center gap-8">
                            {/* "Time Left" Label */}
                            <div
                                className="leading-none font-bold"
                                style={{
                                    fontSize: `${responsiveUpcomingSongSize * 2.5}px`,
                                    color: isTimerWarning ? '#EF4444' : '#FFA500',
                                    textAlign: 'center',
                                    opacity: 1,
                                    animation: isTimerWarning ? 'pulse 1s infinite' : 'none',
                                }}
                            >
                                Time Left:
                            </div>

                            {/* Timer Display */}
                            <div
                                className="leading-none font-bold font-mono w-full"
                                style={{
                                    fontSize: `${responsiveLiveFontSize * 2}px`,
                                    color: isTimerWarning ? '#EF4444' : '#FFFFFF',
                                    textAlign: 'center',
                                    opacity: 1,
                                    animation: isTimerWarning ? 'pulse 1s infinite' : 'none',
                                }}
                            >
                                {timerDisplay}
                            </div>
                        </div>
                    </div>
                ) : customMessagesFullScreen && currentMessage ? (
                    <div className="absolute inset-0 flex flex-col items-center justify-center px-8 sm:px-12 md:px-16">
                        <motion.div
                            key={`fullscreen-message-${currentMessageIndex}`}
                            initial={{ opacity: 0, scale: 0.9 }}
                            animate={{ opacity: 1, scale: 1 }}
                            exit={{ opacity: 0, scale: 0.9 }}
                            transition={{ duration: 0.5 }}
                            className="w-full"
                        >
                            <div
                                className="leading-tight font-bold w-full"
                                style={{
                                    fontSize: `${responsiveLiveFontSize * 1.2}px`,
                                    color: '#FFFFFF',
                                    textAlign: 'center',
                                    wordBreak: 'break-word',
                                    hyphens: 'auto',
                                    opacity: 1,
                                }}
                            >
                                {currentMessage.text || currentMessage}
                            </div>
                        </motion.div>
                    </div>
                ) : isVisible ? (
                    <div className="absolute inset-0 flex flex-col items-center justify-center px-8 sm:px-12 md:px-16">
                        {showChordChartView ? (
                            <div className="flex w-full h-full items-center justify-center py-4" data-testid="stage-chord-chart">
                                <ChordChartView
                                    chart={chordChart}
                                    activeLine={currentLine >= 0 ? lyrics[currentLine] : null}
                                    activeLineIndex={currentLine}
                                    lyrics={lyrics}
                                    transpose={stageTranspose}
                                    onTransposeChange={handleStageTranspose}
                                    notation={chordNotation}
                                    baseFontSize={chordBaseFontSize}
                                    color={liveColor}
                                    activeSectionLabel={activeChordSectionLabel}
                                    songTitle={lyricsFileName}
                                />
                            </div>
                        ) : (
                        <motion.div
                            key={`${selectedLine}-${lyricsFileName}`}
                            className="w-full flex flex-col items-stretch gap-4 sm:gap-6 md:gap-8"
                            initial={
                                !shouldAnimate ? {} :
                                transitionAnimation === 'slide'
                                    ? { y: prevLineRef.current !== null && prevLineRef.current < currentLine ? 100 : -100 }
                                    : transitionAnimation === 'fade'
                                        ? { opacity: 0 }
                                        : {}
                            }
                            animate={
                                !shouldAnimate ? {} :
                                transitionAnimation === 'slide'
                                    ? { y: 0 }
                                    : transitionAnimation === 'fade'
                                        ? { opacity: 1 }
                                        : {}
                            }
                            exit={
                                !shouldAnimate ? {} :
                                transitionAnimation === 'slide'
                                    ? { y: prevLineRef.current !== null && prevLineRef.current < currentLine ? -100 : 100 }
                                    : transitionAnimation === 'fade'
                                        ? { opacity: 0 }
                                        : {}
                            }
                            transition={
                                !shouldAnimate ? { duration: 0 } :
                                transitionAnimation === 'slide'
                                    ? gpuEffectsOff
                                        ? {
                                            duration: (transitionSpeed || 300) / 1000,
                                            ease: 'easeOut',
                                        }
                                        : {
                                            type: 'spring',
                                            stiffness: 200,
                                            damping: 25,
                                            mass: 0.8,
                                        }
                                    : transitionAnimation === 'fade'
                                        ? {
                                            duration: (transitionSpeed || 300) / 1000,
                                            ease: 'easeInOut',
                                        }
                                        : {
                                            duration: 0,
                                        }
                            }
                        >
                            {/* Previous Line */}
                            <div
                                className="w-full flex-shrink-0"
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: getJustifyContent(prevAlign),
                                    minHeight: `${responsivePrevFontSize * 1.5}px`,
                                    opacity: shouldShowPrevLine ? 1 : 0,
                                }}
                            >
                                {shouldShowPrevLine && (
                                    <motion.div
                                        className="leading-none"
                                        initial={false}
                                        animate={{
                                            fontSize: `${responsivePrevFontSize}px`,
                                            color: prevColor,
                                            opacity: 1,
                                        }}
                                        transition={{
                                            fontSize: gpuEffectsOff
                                                ? {
                                                    duration: (transitionSpeed || 300) / 1000,
                                                    ease: 'easeOut',
                                                }
                                                : {
                                                    type: 'spring',
                                                    stiffness: 250,
                                                    damping: 25,
                                                },
                                            color: {
                                                duration: transitionSpeed / 1000,
                                                ease: 'easeInOut',
                                            },
                                            opacity: {
                                                duration: 0.2,
                                                ease: 'easeInOut',
                                            },
                                        }}
                                        style={{
                                            fontWeight: prevBold ? 'bold' : 'normal',
                                            textAlign: getTextAlign(prevAlign),
                                        }}
                                    >
                                        {renderLineContent(getLineText(currentLine - 1), prevColor, responsivePrevFontSize, 'prev')}
                                    </motion.div>
                                )}
                            </div>

                            {/* Current/Live Line */}
                            <div
                                className="w-full flex-shrink-0"
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: getJustifyContent(liveAlign),
                                    minHeight: `${responsiveLiveFontSize * 1.5}px`,
                                }}
                            >
                                <motion.div
                                    ref={textContainerRef}
                                    className={isNoteMode ? 'w-full' : 'leading-none'}
                                    initial={{ scale: 0.95 }}
                                    animate={{ scale: 1 }}
                                    transition={performanceSettings.gpuEffects === false
                                        ? { type: 'tween', duration: 0.2, ease: 'easeOut' }
                                        : {
                                            type: 'spring',
                                            stiffness: 300,
                                            damping: 25,
                                        }}
                                    style={{
                                        fontSize: isNoteMode ? `${stageNoteBaseFontSize}px` : `${adjustedFontSize ?? responsiveLiveFontSize}px`,
                                        color: liveColor,
                                        fontWeight: liveBold ? 'bold' : 'normal',
                                        textAlign: getTextAlign(liveAlign),
                                        lineHeight: isNoteMode ? 1.4 : 1.05,
                                        width: '100%',
                                    }}
                                >
                                    {(!isNoteMode && contentMode === 'bible' && parallelBible)
                                        ? (() => {
                                            const secondarySlides = parallelBible.slides?.length
                                                ? parallelBible.slides
                                                : (parallelBible.text ? [parallelBible.text] : []);
                                            const secondaryIndex = Number.isInteger(currentLine)
                                                ? Math.min(Math.max(currentLine, 0), Math.max(secondarySlides.length - 1, 0))
                                                : 0;
                                            return (
                                                <ParallelBibleDisplay
                                                    primaryText={processDisplayText(stageDisplayLine)}
                                                    primaryLabel={bibleVersion || ''}
                                                    secondaryText={processDisplayText(secondarySlides[secondaryIndex] ?? '')}
                                                    secondaryLabel={parallelBible.bible || ''}
                                                    layout={normalizeParallelLayout(stageSettings?.parallelLayout)}
                                                    fontFamily={fontStyle}
                                                    fontWeight={liveBold ? 'bold' : 'normal'}
                                                    fontStyle={liveItalic ? 'italic' : 'normal'}
                                                    textDecoration={liveUnderline ? 'underline' : 'none'}
                                                    primaryColor={liveColor}
                                                    secondaryColor={translationLineColor}
                                                    textAlign={getTextAlign(liveAlign)}
                                                    lineHeight={1.25}
                                                />
                                            );
                                        })()
                                        : renderLineContent(stageDisplayLine, liveColor, isNoteMode ? stageNoteBaseFontSize : (adjustedFontSize ?? responsiveLiveFontSize), 'live')}
                                </motion.div>
                            </div>

                            {/* Next Line */}
                            <div
                                className="w-full flex-shrink-0"
                                style={{
                                    display: 'flex',
                                    alignItems: 'flex-start',
                                    justifyContent: getJustifyContent(nextAlign),
                                    minHeight: `${responsiveNextFontSize * 1.5}px`,
                                    opacity: (showNextLine && currentLine < lyrics.length - 1) ? 1 : 0,
                                }}
                            >
                                {showNextLine && currentLine < lyrics.length - 1 && (
                                    <>
                                        {showNextArrow && (
                                            <motion.div
                                                initial={{ opacity: 0, x: -10 }}
                                                animate={{ opacity: 1, x: 0 }}
                                                transition={{
                                                    delay: 0.1,
                                                    duration: 0.3,
                                                    ease: 'easeOut',
                                                }}
                                                style={{
                                                    paddingTop: '0.15em',
                                                }}
                                            >
                                                <ChevronRight
                                                    size={responsiveNextFontSize * 0.8}
                                                    style={{
                                                        color: nextArrowColor,
                                                        flexShrink: 0,
                                                        marginRight: '0.5rem',
                                                    }}
                                                />
                                            </motion.div>
                                        )}
                                        <motion.div
                                            className="leading-none"
                                            initial={false}
                                            animate={{
                                                fontSize: `${responsiveNextFontSize}px`,
                                                color: nextColor,
                                            }}
                                            transition={{
                                                fontSize: gpuEffectsOff
                                                    ? {
                                                        duration: (transitionSpeed || 300) / 1000,
                                                        ease: 'easeOut',
                                                    }
                                                    : {
                                                        type: 'spring',
                                                        stiffness: 250,
                                                        damping: 25,
                                                    },
                                                color: {
                                                    duration: transitionSpeed / 1000,
                                                    ease: 'easeInOut',
                                                },
                                            }}
                                            style={{
                                                fontWeight: nextBold ? 'bold' : 'normal',
                                                textAlign: getTextAlign(nextAlign),
                                            }}
                                        >
                                            {renderLineContent(getLineText(currentLine + 1), nextColor, responsiveNextFontSize, 'next')}
                                        </motion.div>
                                    </>
                                )}
                            </div>
                        </motion.div>
                        )}
                    </div>
                ) : shouldShowWaiting ? (
                    <div className="absolute inset-0 flex items-center justify-center px-8">
                        <div
                            className="text-center opacity-30 leading-none"
                            style={{
                                fontSize: `${responsiveLiveFontSize}px`,
                                color: liveColor,
                            }}
                        >
                            Waiting for lyrics...
                        </div>
                    </div>
                ) : null}
            </div>
            )}

            {isVisible && bibleReferenceDisplay && !shouldShowOffScreenImage && (
                <div
                    className="absolute z-20"
                    style={{
                        color: liveColor,
                        fontFamily: fontStyle,
                        fontSize: `${bibleReferenceSize * scaleFactor}px`,
                        fontWeight: liveBold ? 'bold' : 'normal',
                        pointerEvents: 'none',
                        maxWidth: '75vw',
                        textShadow: '0 2px 8px rgba(0,0,0,0.65)',
                        ...getBibleReferenceOverlayStyle(),
                    }}
                >
                    {bibleReferenceDisplay}
                </div>
            )}

            {/* Bottom Bar - Time and Messages (hidden when off-screen image is showing) */}
            {!shouldShowOffScreenImage && (
            <div
                className="relative z-10 flex-shrink-0 px-8 sm:px-12 md:px-16 py-6 sm:py-8 flex justify-between items-center leading-none"
                style={{
                    fontSize: `${responsiveBottomBarSize}px`,
                    color: bottomBarColor,
                }}
            >
                {/* Left: Time and Timer */}
                <div className="flex items-center gap-4 leading-none">
                    {showTime && (
                        <div className="font-mono leading-none">{formatTime(currentTime)}</div>
                    )}
                    {timerDisplay && (
                        <>
                            <div className="opacity-50 leading-none">|</div>
                            <div className={`font-mono leading-none ${timerState.running && !timerState.paused ? 'text-green-400' : ''}`}>
                                Time Left: {timerDisplay}
                            </div>
                        </>
                    )}
                </div>

                {/* Right: Custom Messages */}
                <div className="flex-1 flex justify-end overflow-hidden">
                    {currentMessage && (
                        <motion.div
                            key={`message-${currentMessageIndex}`}
                            initial={{ y: 20, opacity: 0 }}
                            animate={{ y: 0, opacity: 1 }}
                            exit={{ y: -20, opacity: 0 }}
                            transition={{ duration: 0.5 }}
                            className="text-right leading-none"
                        >
                            {currentMessage.text || currentMessage}
                        </motion.div>
                    )}
                </div>
            </div>
            )}
            {activeTicker && (
                <TickerOverlay item={activeTicker} reduceMotion={!!performanceSettings.reducedGraphics} />
            )}
        </div>
    );
};

export default StageOutput;
