import { useState, useEffect, useRef, useMemo, FC, Dispatch, SetStateAction } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Radio,
  Play,
  Square,
  SkipForward,
  Shuffle,
  ListPlus,
  Share2,
  Copy,
  Check,
  Disc3,
  Layers,
  Activity,
  Trash2,
  RefreshCw,
  Mic,
  MicOff,
  MonitorSpeaker,
  Link2,
  TriangleAlert,
  BookOpen,
  HelpCircle,
  Pencil,
  Save,
  X,
  FolderOpen,
} from 'lucide-react';
import { Track } from '../types';
import type { RadioBroadcastMixer } from '../lib/radioMixer';
import { lobby } from '../lib/freenetLobby';
import { announceToHub, DEFAULT_HUB_URL } from '../lib/sporefmHub';
import { StationHeader } from './StationHeader';
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { newAudioContext, startPcmPlayback, usingLibp2p } from '../lib/rtc';
import { libp2p } from '../lib/libp2p';
import { META_NOTES_MAX, shortPeer, type RadioMeta } from '../lib/libp2pRadio';
import { createRadioOffer, completeRadioOffer, inviteNeedsAnswer, sendRadioMeta } from '../lib/webrtcSignal';
import {
  FreenetRadioBroadcaster,
  ListenerPeerInfo,
  getOrCreateLocalRoomId,
  regenerateLocalRoomId,
} from '../lib/freenetRadio';

interface RadioViewProps {
  /** Our nickname: the default DJ name. */
  username: string;
  shares: Track[];
  onPlayTrack: (track: Track) => void;
  currentPlayingTrack: Track | null;
  isPlaying: boolean;
  /** A live MediaStream of whatever the docked player is currently playing (null until a track has
   *  loaded once); this is what an invited listener actually hears. */
  broadcastStream: MediaStream | null;
  /** Web Audio broadcast mixer from AudioPlayerBar, for DJ talkover mic + smooth ducking. */
  broadcastMixer?: RadioBroadcastMixer | null;
  /** Smoothly ducks the DJ's local player volume during talkover (1 = full volume). */
  onLocalDuckFactorChange?: (factor: number) => void;
  /** False when Radio Broadcast tab is hidden (gates keyboard Push-to-Talk). */
  isVisible?: boolean;
  onBroadcastingChange?: (live: boolean) => void;
  broadcastQueue: Track[];
  queueIndex: number;
  onSetBroadcastQueue: Dispatch<SetStateAction<Track[]>>;
  onSetQueueIndex: Dispatch<SetStateAction<number>>;
  sourceMode: BroadcastSourceMode;
  onSourceModeChange: (mode: BroadcastSourceMode) => void;
}

type BroadcastSourceMode = 'playlist' | 'mic' | 'system' | 'url';

/** A libp2p listener: their PeerId, and whether the relay or we send them the audio. */
interface Libp2pPeerInfo {
  id: string;
  state: RTCPeerConnectionState;
  peer: string;
  relayed: boolean;
}

interface ListenerConnection {
  id: string;
  pc: RTCPeerConnection;
  state: RTCPeerConnectionState;
}

interface TrackNotes {
  track_notes: string;
  track_source: string | null;
  playlist_notes: string;
  playlist_source: string | null;
  track_sidecar_path: string;
  playlist_sidecar_path: string;
}

const SILENCE_AFTER_MS = 3000;

/**
 * True once `stream` has had a peak level of exactly 0 for SILENCE_AFTER_MS while `active`, i.e.
 * only silence goes out (nothing playing, a CORS-tainted URL, a source that stopped delivering).
 */
function useSilentStream(stream: MediaStream | null, active: boolean): boolean {
  const [silent, setSilent] = useState(false);
  useEffect(() => {
    setSilent(false);
    if (!active || !stream) return;
    if (stream.getAudioTracks().length === 0) {
      setSilent(true);
      return;
    }
    const ctx = newAudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let lastSound = performance.now();
    const timer = setInterval(() => {
      // A context that isn't running reads zeros without the stream being silent: don't warn then.
      if (ctx.state === 'running') {
        analyser.getFloatTimeDomainData(samples);
        if (samples.some((x) => x !== 0)) lastSound = performance.now();
      } else {
        lastSound = performance.now();
      }
      setSilent(performance.now() - lastSound >= SILENCE_AFTER_MS);
    }, 250);
    return () => {
      clearInterval(timer);
      void ctx.close().catch(() => {});
    };
  }, [stream, active]);
  return silent;
}

export const RadioView: FC<RadioViewProps> = ({
  username,
  shares,
  onPlayTrack,
  currentPlayingTrack,
  isPlaying,
  broadcastStream,
  broadcastMixer = null,
  onLocalDuckFactorChange,
  isVisible = true,
  onBroadcastingChange,
  broadcastQueue,
  queueIndex,
  onSetBroadcastQueue,
  onSetQueueIndex,
  sourceMode,
  onSourceModeChange,
}) => {
  // Station configuration
  const [stationName, setStationName] = useState(() => localStorage.getItem('spore_station_name') || 'Spore Sovereign FM');
  useEffect(() => localStorage.setItem('spore_station_name', stationName), [stationName]);
  const [genre, setGenre] = useState(() => localStorage.getItem('spore_station_genre') ?? 'Electronic / Ambient / IDM');
  useEffect(() => localStorage.setItem('spore_station_genre', genre), [genre]);
  // The DJ handle follows the username until the user sets one; clearing it follows again.
  const [djName, setDjName] = useState(() => localStorage.getItem('spore_dj_name') ?? username);
  useEffect(() => {
    if (localStorage.getItem('spore_dj_name') === null) setDjName(username);
  }, [username]);
  const changeDjName = (name: string) => {
    if (name) localStorage.setItem('spore_dj_name', name);
    else localStorage.removeItem('spore_dj_name');
    setDjName(name);
  };
  const [roomId, setRoomId] = useState(() => getOrCreateLocalRoomId());

  // External audio source state
  const [audioDevices, setAudioDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [externalUrl, setExternalUrl] = useState('');
  const [externalStream, setExternalStream] = useState<MediaStream | null>(null);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [sourceStatus, setSourceStatus] = useState<string | null>(null);
  const externalAudioElRef = useRef<HTMLAudioElement | null>(null);
  const externalAudioCtxRef = useRef<AudioContext | null>(null);
  const nativeSystemAudioRef = useRef(false);
  const [outputDevices, setOutputDevices] = useState<{ name: string; description: string }[]>([]);
  const [selectedOutput, setSelectedOutput] = useState(''); // '' = default output

  // DJ Mic Talkover state (playlist mode)
  const [talkMicDeviceId, setTalkMicDeviceId] = useState(() => localStorage.getItem('spore_talkover_mic_id') || '');
  useEffect(() => localStorage.setItem('spore_talkover_mic_id', talkMicDeviceId), [talkMicDeviceId]);
  const [voiceProcessing, setVoiceProcessing] = useState(() => localStorage.getItem('spore_talkover_voice_fx') !== 'false');
  useEffect(() => localStorage.setItem('spore_talkover_voice_fx', String(voiceProcessing)), [voiceProcessing]);
  const [duckLevel, setDuckLevel] = useState(() => {
    const parsed = Number(localStorage.getItem('spore_talkover_duck'));
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= 0.6 ? parsed : 0.2;
  });
  useEffect(() => localStorage.setItem('spore_talkover_duck', String(duckLevel)), [duckLevel]);
  const [micGain, setMicGain] = useState(() => {
    const parsed = Number(localStorage.getItem('spore_talkover_mic_gain'));
    return Number.isFinite(parsed) && parsed >= 0.5 && parsed <= 2.0 ? parsed : 1.0;
  });
  useEffect(() => localStorage.setItem('spore_talkover_mic_gain', String(micGain)), [micGain]);

  const [talkMicArmed, setTalkMicArmed] = useState(false);
  const [talkMicLabel, setTalkMicLabel] = useState<string | null>(null);
  const [talkMicError, setTalkMicError] = useState<string | null>(null);
  const [pttHeld, setPttHeld] = useState(false);
  const [micLatched, setMicLatched] = useState(false);
  const [micMeterLevel, setMicMeterLevel] = useState(0);
  const isTalkingOver = talkMicArmed && (pttHeld || micLatched);

  const mountedRef = useRef(true);
  const sourceModeRef = useRef(sourceMode);
  sourceModeRef.current = sourceMode;
  const mixerRef = useRef<RadioBroadcastMixer | null>(broadcastMixer);
  mixerRef.current = broadcastMixer;
  const localDuckCbRef = useRef(onLocalDuckFactorChange);
  localDuckCbRef.current = onLocalDuckFactorChange;
  const pointerHeldRef = useRef(false);
  const isArmingRef = useRef(false);

  const activeBroadcastStream = sourceMode === 'playlist' ? broadcastStream : externalStream;

  // Radio operational state
  const [isBroadcasting, setIsBroadcasting] = useState(false);
  const transmittingSilence = useSilentStream(activeBroadcastStream, isBroadcasting);
  const [uptimeSeconds, setUptimeSeconds] = useState(0);
  const [lastHeartbeatSecsAgo, setLastHeartbeatSecsAgo] = useState(0);
  const [ringSlot, setRingSlot] = useState(0);
  const [copiedLink, setCopiedLink] = useState(false);
  const [listInLobby, setListInLobby] = useState(false);
  const [listOnHub, setListOnHub] = useState(() => localStorage.getItem('spore_list_on_sporefm') === 'true');
  useEffect(() => localStorage.setItem('spore_list_on_sporefm', String(listOnHub)), [listOnHub]);
  const hubUrl = localStorage.getItem('spore_hub_url') || DEFAULT_HUB_URL;
  const [isEditingSettings, setIsEditingSettings] = useState(false);

  // --- Freenet P2P Broadcast (1-click automatic signaling) ---
  const broadcasterRef = useRef<FreenetRadioBroadcaster | null>(null);
  const [freenetPeers, setFreenetPeers] = useState<ListenerPeerInfo[]>([]);
  // libp2p listeners, however they got the station's invite (Freenet, or a shared code).
  const [libp2pPeers, setLibp2pPeers] = useState<Libp2pPeerInfo[]>([]);
  const peers: (ListenerPeerInfo & Partial<Libp2pPeerInfo>)[] = [...freenetPeers, ...libp2pPeers];
  const [freenetStatus, setFreenetStatus] = useState<string | null>(null);
  const [freenetError, setFreenetError] = useState<string | null>(null);

  // --- Manual WebRTC fallback (no Freenet) ---
  const [listenerConnections, setListenerConnections] = useState<ListenerConnection[]>([]);
  const [pendingInvite, setPendingInvite] = useState<{ pc: RTCPeerConnection | null; code: string } | null>(null);
  const [pendingAnswerInput, setPendingAnswerInput] = useState('');
  const [inviteCopied, setInviteCopied] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const listenersCount =
    peers.filter((c) => c.state === 'connected').length +
    listenerConnections.filter((c) => c.state === 'connected').length;

  const handleGenerateInvite = async () => {
    setInviteError(null);
    if (!activeBroadcastStream) {
      setInviteError('Load a track or connect an external audio source first.');
      return;
    }
    try {
      const { pc, inviteCode } = await createRadioOffer(activeBroadcastStream);
      setPendingInvite({ pc, code: inviteCode });
      setPendingAnswerInput('');
      if (!pc) return; // libp2p: the station's invite; listeners show up in libp2pPeers
      sendRadioMeta(pc, buildLiveMeta());
      const id = `listener-${Date.now()}`;
      pc.addEventListener('connectionstatechange', () => {
        setListenerConnections((prev) => prev.map((c) => (c.id === id ? { ...c, state: pc.connectionState } : c)));
      });
      setListenerConnections((prev) => [...prev, { id, pc, state: pc.connectionState }]);
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCompleteInvite = async () => {
    if (!pendingInvite?.pc || !pendingAnswerInput.trim()) return;
    try {
      await completeRadioOffer(pendingInvite.pc, pendingAnswerInput.trim());
      setPendingInvite(null);
      setPendingAnswerInput('');
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyInviteCode = () => {
    if (!pendingInvite) return;
    navigator.clipboard.writeText(pendingInvite.code);
    setInviteCopied(true);
    setTimeout(() => setInviteCopied(false), 2000);
  };

  // Broadcast timer & heartbeat simulator
  useEffect(() => {
    if (!isBroadcasting) {
      setUptimeSeconds(0);
      setLastHeartbeatSecsAgo(0);
      return;
    }

    const timer = setInterval(() => {
      setUptimeSeconds((prev) => prev + 1);
      setLastHeartbeatSecsAgo((prev) => {
        if (prev >= 25) {
          // Heartbeat pulse every 25s, rotate ring buffer slot (0 to 3)
          setRingSlot((s) => (s + 1) % 4);
          return 0;
        }
        return prev + 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [isBroadcasting]);

  // Track queue progression when broadcasting
  const currentBroadcastTrack = broadcastQueue[queueIndex] || null;
  const activeDeckTrack = isBroadcasting && currentPlayingTrack ? currentPlayingTrack : currentBroadcastTrack;

  // Liner Notes state (read lazily from Rust sidecar reader when track changes)
  const [sendNotes, setSendNotes] = useState(() => localStorage.getItem('spore_radio_send_notes') !== 'false');
  useEffect(() => localStorage.setItem('spore_radio_send_notes', String(sendNotes)), [sendNotes]);
  const [activeNotes, setActiveNotes] = useState<TrackNotes | null>(null);
  const [notesTab, setNotesTab] = useState<'track' | 'playlist'>('track');
  const [editingNotesTab, setEditingNotesTab] = useState<'track' | 'playlist' | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [isSavingNote, setIsSavingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteStatus, setNoteStatus] = useState<string | null>(null);
  const [showNotesGuide, setShowNotesGuide] = useState(false);

  // Folder selector for queueing album/genre subfolders
  const [selectedFolder, setSelectedFolder] = useState('__ALL__');
  const folderGroups = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of shares) {
      const key = t.folder || '';
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([key, count]) => ({
        key,
        label: key || '(Root folder)',
        count,
      }))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }));
  }, [shares]);

  useEffect(() => {
    if (selectedFolder !== '__ALL__' && !folderGroups.some((g) => g.key === selectedFolder)) {
      setSelectedFolder('__ALL__');
    }
  }, [folderGroups, selectedFolder]);

  useEffect(() => {
    const trackPath = activeDeckTrack?.path;
    if (sourceMode !== 'playlist' || !trackPath || !isTauri()) {
      setActiveNotes(null);
      setEditingNotesTab(null);
      setNoteError(null);
      return;
    }
    let cancelled = false;
    setEditingNotesTab(null);
    setNoteError(null);
    invoke<TrackNotes>('read_track_notes', { trackPath })
      .then((notes) => {
        if (!cancelled) setActiveNotes(notes);
      })
      .catch((err) => {
        if (!cancelled) {
          setActiveNotes(null);
          setNoteError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeDeckTrack?.path, sourceMode, isVisible]);

  const handleStartEditNote = (tab: 'track' | 'playlist') => {
    if (!activeNotes) return;
    setNoteError(null);
    setNoteStatus(null);
    setNoteDraft(tab === 'track' ? activeNotes.track_notes : activeNotes.playlist_notes);
    setEditingNotesTab(tab);
  };

  const handleSaveNote = async () => {
    if (!activeNotes || !editingNotesTab || !activeDeckTrack?.path) return;
    const filePath = editingNotesTab === 'track' ? activeNotes.track_sidecar_path : activeNotes.playlist_sidecar_path;
    setIsSavingNote(true);
    setNoteError(null);
    setNoteStatus(null);
    try {
      await invoke('save_note_file', { filePath, content: noteDraft });
      const refreshed = await invoke<TrackNotes>('read_track_notes', { trackPath: activeDeckTrack.path });
      setActiveNotes(refreshed);
      setEditingNotesTab(null);
      setNoteStatus('Saved to disk');
      setTimeout(() => setNoteStatus((cur) => (cur === 'Saved to disk' ? null : cur)), 2500);
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSavingNote(false);
    }
  };

  // The queue is the whole library after a scan and this view stays mounted: only render visible rows.
  const queueScrollRef = useRef<HTMLDivElement>(null);
  const queueVirtualizer = useVirtualizer({
    count: broadcastQueue.length,
    getScrollElement: () => queueScrollRef.current,
    estimateSize: () => 56,
    overscan: 10,
  });
  const radioPermalink = `spore:radio:${roomId}`;

  const getNowPlayingLabel = () => {
    if (sourceMode === 'mic') return 'Live Audio Input (Mic / Line-In)';
    if (sourceMode === 'system') return 'System / App Audio Capture';
    if (sourceMode === 'url') return externalUrl ? `External Stream: ${externalUrl}` : 'External Audio Stream';
    const activeTrack = isBroadcasting && currentPlayingTrack ? currentPlayingTrack : currentBroadcastTrack;
    return activeTrack ? `${activeTrack.artist} - ${activeTrack.title}` : 'Live Audio Stream';
  };

  // Notify parent App when broadcasting state changes (for tab badge)
  useEffect(() => {
    onBroadcastingChange?.(isBroadcasting);
  }, [isBroadcasting, onBroadcastingChange]);

  const stopExternalSource = () => {
    if (externalStream) {
      externalStream.getTracks().forEach((t) => t.stop());
      setExternalStream(null);
    }
    if (externalAudioElRef.current) {
      externalAudioElRef.current.pause();
      externalAudioElRef.current.src = '';
      externalAudioElRef.current = null;
    }
    if (externalAudioCtxRef.current) {
      void externalAudioCtxRef.current.close().catch(() => {});
      externalAudioCtxRef.current = null;
    }
    if (nativeSystemAudioRef.current) {
      nativeSystemAudioRef.current = false;
      invoke('system_audio_stop').catch((e) => console.error('[radio] system_audio_stop failed:', e));
    }
    setSourceStatus(null);
  };

  const refreshAudioDevices = async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === 'audioinput');
      setAudioDevices(inputs);
      if (!selectedDeviceId && inputs.length > 0) {
        setSelectedDeviceId(inputs[0].deviceId);
      }
    } catch {}
  };

  useEffect(() => {
    if (sourceMode === 'mic' || sourceMode === 'playlist') {
      void refreshAudioDevices();
    }
  }, [sourceMode]);

  const handleDisarmTalkMic = () => {
    pointerHeldRef.current = false;
    setPttHeld(false);
    setMicLatched(false);
    setTalkMicArmed(false);
    setTalkMicLabel(null);
    setMicMeterLevel(0);
    mixerRef.current?.disarmMic();
  };

  const handleArmTalkMic = async (deviceId?: string, opts?: { processing?: boolean }): Promise<boolean> => {
    // Resume synchronously inside the user gesture before any await (WebKit requirement).
    const mixer = mixerRef.current;
    mixer?.resume();
    if (!mixer) {
      setTalkMicError('Audio mixer is not ready yet.');
      return false;
    }
    if (isArmingRef.current) return false;
    isArmingRef.current = true;
    setTalkMicError(null);
    const targetDevice = deviceId ?? talkMicDeviceId;
    const useFx = opts?.processing ?? voiceProcessing;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(targetDevice ? { deviceId: { exact: targetDevice } } : {}),
          echoCancellation: useFx,
          noiseSuppression: useFx,
          autoGainControl: useFx,
        },
        video: false,
      });
      if (!mountedRef.current || sourceModeRef.current !== 'playlist') {
        stream.getTracks().forEach((t) => t.stop());
        return false;
      }
      mixer.setDuckLevel(duckLevel);
      mixer.setMicVolume(micGain);
      mixer.armMic(stream, () => {
        if (!mountedRef.current) return;
        pointerHeldRef.current = false;
        setTalkMicArmed(false);
        setPttHeld(false);
        setMicLatched(false);
        setTalkMicLabel(null);
        setMicMeterLevel(0);
        setTalkMicError('Microphone disconnected.');
      });
      setTalkMicArmed(true);
      setTalkMicLabel(stream.getAudioTracks()[0]?.label || 'Microphone');
      void refreshAudioDevices();
      return true;
    } catch (err) {
      if (mountedRef.current) {
        setTalkMicError(err instanceof Error ? err.message : 'Could not access microphone.');
      }
      return false;
    } finally {
      isArmingRef.current = false;
    }
  };

  const handleSelectTalkMic = (id: string) => {
    setTalkMicDeviceId(id);
    if (talkMicArmed) {
      setPttHeld(false);
      setMicLatched(false);
      void handleArmTalkMic(id);
    }
  };

  const handleToggleVoiceProcessing = (enabled: boolean) => {
    setVoiceProcessing(enabled);
    if (talkMicArmed) {
      setPttHeld(false);
      setMicLatched(false);
      void handleArmTalkMic(talkMicDeviceId, { processing: enabled });
    }
  };

  const handleToggleMicLatch = () => {
    mixerRef.current?.resume();
    if (micLatched) {
      setMicLatched(false);
      return;
    }
    if (talkMicArmed) {
      setMicLatched(true);
      return;
    }
    void handleArmTalkMic().then((ok) => {
      if (ok && mountedRef.current && sourceModeRef.current === 'playlist') {
        setMicLatched(true);
      }
    });
  };

  const handlePttPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    mixerRef.current?.resume();
    pointerHeldRef.current = true;
    if (talkMicArmed) {
      setPttHeld(true);
    } else if (!isArmingRef.current) {
      void handleArmTalkMic().then((ok) => {
        if (ok && pointerHeldRef.current && mountedRef.current && sourceModeRef.current === 'playlist') {
          setPttHeld(true);
        }
      });
    }
  };

  const handlePttPointerUp = () => {
    pointerHeldRef.current = false;
    setPttHeld(false);
  };

  useEffect(() => {
    broadcastMixer?.setDuckLevel(duckLevel);
  }, [broadcastMixer, duckLevel]);

  useEffect(() => {
    broadcastMixer?.setMicVolume(micGain);
  }, [broadcastMixer, micGain]);

  useEffect(() => {
    broadcastMixer?.setTalking(isTalkingOver);
    onLocalDuckFactorChange?.(isTalkingOver ? duckLevel : 1);
  }, [broadcastMixer, isTalkingOver, duckLevel, onLocalDuckFactorChange]);

  useEffect(() => {
    if (!talkMicArmed || !broadcastMixer) {
      setMicMeterLevel(0);
      return;
    }
    const timer = setInterval(() => setMicMeterLevel(broadcastMixer.getMicLevel()), 50);
    return () => {
      clearInterval(timer);
      setMicMeterLevel(0);
    };
  }, [talkMicArmed, broadcastMixer]);

  // Disarm talkover mic when leaving playlist mode so Mic / Line-In doesn't fight over the device.
  useEffect(() => {
    if (sourceMode !== 'playlist') {
      handleDisarmTalkMic();
      onLocalDuckFactorChange?.(1);
    }
  }, [sourceMode, onLocalDuckFactorChange]);

  // Release momentary Push-to-Talk when tab becomes hidden (micLatched stays on for reading #lobby).
  useEffect(() => {
    if (!isVisible) {
      pointerHeldRef.current = false;
      setPttHeld(false);
    }
  }, [isVisible]);

  // Keyboard Push-to-Talk (T key), only when Broadcast tab is visible and mic is armed in playlist mode.
  useEffect(() => {
    if (!isVisible || sourceMode !== 'playlist' || !talkMicArmed) return;
    const isEditable = (el: Element | null) => {
      if (!el) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (el as HTMLElement).isContentEditable;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'KeyT' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditable(document.activeElement)) return;
      mixerRef.current?.resume();
      setPttHeld(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'KeyT') return;
      setPttHeld(false);
    };
    const onBlur = () => {
      pointerHeldRef.current = false;
      setPttHeld(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [isVisible, sourceMode, talkMicArmed]);

  const handleConnectMic = async (deviceId?: string) => {
    setSourceError(null);
    stopExternalSource();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      });
      setExternalStream(stream);
      const label = stream.getAudioTracks()[0]?.label || 'Audio Input';
      setSourceStatus(`Connected: ${label}`);
      void refreshAudioDevices();
    } catch (err) {
      setSourceError(err instanceof Error ? err.message : 'Could not access audio input device.');
    }
  };

  // WebKitGTK's getDisplayMedia can't share audio, so on Linux the backend records the default
  // output's monitor (system_audio.rs) and streams PCM here.
  const nativeSystemAudio = isTauri() && /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);

  const refreshOutputDevices = async () => {
    try {
      const devices = await invoke<{ name: string; description: string }[]>('system_audio_devices');
      // Only on change: refreshing on focus must not re-render the list the user is opening.
      setOutputDevices((cur) => (JSON.stringify(cur) === JSON.stringify(devices) ? cur : devices));
      setSelectedOutput((cur) => (cur && !devices.some((d) => d.name === cur) ? '' : cur));
    } catch (err) {
      setSourceError(String(err));
    }
  };

  useEffect(() => {
    if (sourceMode === 'system' && nativeSystemAudio) void refreshOutputDevices();
  }, [sourceMode]);

  const handleConnectNativeSystemAudio = async () => {
    // Created before any await: WebKit only lets an AudioContext run if made inside the click.
    const playback = startPcmPlayback();
    const onPcm = new Channel<ArrayBuffer | string>();
    onPcm.onmessage = (msg) => {
      if (typeof msg !== 'string') {
        playback.pcm.push(new Int16Array(msg));
        return;
      }
      // The capture ended on the Rust side; tear down what's left here.
      nativeSystemAudioRef.current = false;
      playback.stream.getTracks().forEach((t) => t.stop());
      void playback.ctx.close().catch(() => {});
      if (externalAudioCtxRef.current === playback.ctx) externalAudioCtxRef.current = null;
      setExternalStream((s) => (s === playback.stream ? null : s));
      setSourceStatus(null);
      setSourceError(msg);
    };
    externalAudioCtxRef.current = playback.ctx;
    try {
      await invoke('system_audio_start', { device: selectedOutput || null, onPcm });
    } catch (err) {
      void playback.ctx.close().catch(() => {});
      externalAudioCtxRef.current = null;
      setSourceError(String(err));
      return;
    }
    nativeSystemAudioRef.current = true;
    setExternalStream(playback.stream);
    const output = outputDevices.find((d) => d.name === selectedOutput);
    setSourceStatus(`Connected: ${output ? output.description : 'System Audio (default output)'}`);
  };

  const handleConnectSystemAudio = async () => {
    setSourceError(null);
    stopExternalSource();
    if (nativeSystemAudio) return handleConnectNativeSystemAudio();
    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
      displayStream.getVideoTracks().forEach((vt) => {
        vt.stop();
        displayStream.removeTrack(vt);
      });
      if (displayStream.getAudioTracks().length === 0) {
        setSourceError('No audio track captured. Make sure "Share audio" is checked in the prompt.');
        return;
      }
      setExternalStream(displayStream);
      setSourceStatus('Connected: System / App Audio');
    } catch (err) {
      setSourceError(err instanceof Error ? err.message : 'System audio capture was cancelled or unsupported.');
    }
  };

  const handleConnectUrl = async () => {
    setSourceError(null);
    if (!externalUrl.trim()) {
      setSourceError('Enter a valid HTTP/HTTPS audio stream URL.');
      return;
    }
    stopExternalSource();
    try {
      const audio = new Audio();
      audio.crossOrigin = 'anonymous';
      audio.src = externalUrl.trim();
      const ctx = new AudioContext();
      const src = ctx.createMediaElementSource(audio);
      const dest = ctx.createMediaStreamDestination();
      src.connect(dest);
      // Also monitor locally at low/normal volume? Keep muted or let user control; connect to dest only so no double echo unless needed
      await audio.play();
      externalAudioElRef.current = audio;
      externalAudioCtxRef.current = ctx;
      setExternalStream(dest.stream);
      setSourceStatus(`Streaming URL: ${externalUrl.trim()}`);
    } catch (err) {
      setSourceError(
        err instanceof Error
          ? `${err.message} (Note: external HTTP streams must allow CORS for Web Audio capture)`
          : 'Failed to open external stream URL.'
      );
    }
  };

  // Cleanup external source and talkover mic on true unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopExternalSource();
      mixerRef.current?.disarmMic();
      localDuckCbRef.current?.(1);
    };
  }, []);

  // libp2p mode: broadcast for as long as we're live, so the station's invite works for anyone
  // holding it. Declared before the Freenet broadcaster, which hands that invite out.
  useEffect(() => {
    if (!isBroadcasting || !activeBroadcastStream || !usingLibp2p()) return;
    libp2p.onRadioListener = (peer, session) => {
      const update = () => {
        const info = { id: peer, state: session.connectionState, peer, relayed: session.relayed };
        setLibp2pPeers((prev) => (prev.some((p) => p.id === peer) ? prev.map((p) => (p.id === peer ? info : p)) : [...prev, info]));
      };
      session.addEventListener('connectionstatechange', update);
      update();
    };
    const released = libp2p.acquireBroadcast(activeBroadcastStream);
    released.catch((err) => setFreenetError(`libp2p broadcast failed: ${err instanceof Error ? err.message : String(err)}`));
    return () => {
      libp2p.onRadioListener = null;
      void released.then((release) => release(), () => {});
      setLibp2pPeers([]);
    };
  }, [isBroadcasting, activeBroadcastStream]);

  // Automatically start/stop Freenet broadcaster when isBroadcasting + activeBroadcastStream are ready
  useEffect(() => {
    if (!isBroadcasting || !activeBroadcastStream) return;

    const broadcaster = new FreenetRadioBroadcaster();
    broadcasterRef.current = broadcaster;
    setFreenetError(null);

    const nowPlaying = getNowPlayingLabel();

    void broadcaster
      .start(
        roomId,
        {
          station_name: stationName,
          genre,
          dj_name: djName,
          now_playing: nowPlaying,
          live: true,
          ts: Date.now(),
        },
        activeBroadcastStream,
        {
          onListenersChange: setFreenetPeers,
          onStatus: (s) => setFreenetStatus(s),
          onError: (e) => setFreenetError(e),
        }
      )
      .then(() => {
        navigator.clipboard?.writeText(radioPermalink).then(() => {
          setCopiedLink(true);
          setTimeout(() => setCopiedLink(false), 2500);
        }).catch(() => {});
      })
      .catch((err) => {
        setFreenetError(err instanceof Error ? err.message : String(err));
        setFreenetStatus(null);
      });

    return () => {
      void broadcaster.stop();
      if (broadcasterRef.current === broadcaster) {
        broadcasterRef.current = null;
      }
      setFreenetPeers([]);
      setFreenetStatus(null);
    };
  }, [isBroadcasting, activeBroadcastStream, roomId]);

  // Push track / station metadata updates to Freenet while live
  useEffect(() => {
    if (!isBroadcasting || !broadcasterRef.current) return;
    const publish = () =>
      void broadcasterRef.current
        ?.updateStation({
          station_name: stationName,
          genre,
          dj_name: djName,
          now_playing: getNowPlayingLabel(),
          live: true,
          ts: Date.now(),
        })
        .catch(() => {});
    publish();
    // Heartbeat: readers treat a station with an old ts as offline, so a crash doesn't leave it "live".
    const heartbeat = setInterval(publish, 30_000);
    return () => clearInterval(heartbeat);
  }, [isBroadcasting, currentBroadcastTrack, currentPlayingTrack, sourceMode, externalUrl, stationName, genre, djName]);

  const buildLiveMeta = (): RadioMeta => ({
    station_name: stationName,
    genre,
    dj_name: djName,
    now_playing: getNowPlayingLabel(),
    ...(isTalkingOver ? { on_mic: true } : {}),
    ...(sourceMode === 'playlist' && sendNotes && activeNotes?.track_notes ? { track_notes: activeNotes.track_notes } : {}),
    ...(sourceMode === 'playlist' && sendNotes && activeNotes?.playlist_notes ? { playlist_notes: activeNotes.playlist_notes } : {}),
    ...(sourceMode === 'playlist' && activeDeckTrack?.folder ? { folder: activeDeckTrack.folder } : {}),
  });

  // Push live metadata to libp2p radio/2 listeners AND WebRTC radio-meta channels.
  useEffect(() => {
    if (!isBroadcasting) return;
    const meta = buildLiveMeta();
    if (usingLibp2p()) {
      libp2p.setRadioMetadata(meta);
    }
    broadcasterRef.current?.setLiveMeta(meta);
    for (const c of listenerConnections) {
      sendRadioMeta(c.pc, meta);
    }
  }, [
    isBroadcasting,
    currentBroadcastTrack,
    currentPlayingTrack,
    sourceMode,
    externalUrl,
    stationName,
    genre,
    djName,
    isTalkingOver,
    sendNotes,
    activeNotes,
    listenerConnections,
  ]);

  // Public listing in #lobby, opt-in; same 30s heartbeat, unlisted (empty link) when stopped or unticked.
  useEffect(() => {
    if (!isBroadcasting || !listInLobby) return;
    const station = { station_name: stationName, dj_name: djName, genre };
    const publish = (link: string) =>
      void lobby.publishStation({ ...station, link }).catch((e) => console.warn('[Spore Lobby]', e));
    publish(radioPermalink);
    const heartbeat = setInterval(() => publish(radioPermalink), 30_000);
    return () => {
      clearInterval(heartbeat);
      publish('');
    };
  }, [isBroadcasting, listInLobby, radioPermalink, stationName, genre, djName]);

  const nowPlayingRef = useRef(getNowPlayingLabel);
  nowPlayingRef.current = getNowPlayingLabel;

  // Public listing on the SporeFM hub, opt-in: the web can find the station (and play it, in libp2p mode).
  useEffect(() => {
    if (!isBroadcasting || !listOnHub) return;
    const base = { room: roomId, station_name: stationName, dj_name: djName, genre, link: radioPermalink };
    const publish = async () => {
      // Re-read each beat: the invite changes if the station moves to another relay.
      const invite = usingLibp2p() ? await libp2p.stationInvite().catch(() => '') : '';
      await announceToHub(hubUrl, { ...base, now_playing: nowPlayingRef.current(), invite }, true);
    };
    const beat = () => void publish().catch((e) => console.warn('[SporeFM hub]', e));
    beat();
    const heartbeat = setInterval(beat, 30_000);
    return () => {
      clearInterval(heartbeat);
      void announceToHub(hubUrl, { ...base, now_playing: '', invite: '' }, false).catch(() => {});
    };
  }, [isBroadcasting, listOnHub, hubUrl, roomId, radioPermalink, stationName, genre, djName]);

  const handleToggleBroadcast = () => {
    if (isBroadcasting) {
      setIsBroadcasting(false);
      setFreenetError(null);
      listenerConnections.forEach((c) => c.pc.close());
      setListenerConnections([]);
      setPendingInvite(null);
    } else {
      if (sourceMode === 'playlist') {
        let queue = broadcastQueue;
        if (queue.length === 0 && shares.length > 0) {
          queue = shares;
          onSetBroadcastQueue(queue);
          onSetQueueIndex(0);
        }
        const trackToPlay = queue[queueIndex] ?? queue[0] ?? null;
        setIsBroadcasting(true);
        // Always start audio playback if paused or playing a different track so broadcastStream stays live
        if (trackToPlay && (!isPlaying || currentPlayingTrack?.path !== trackToPlay.path)) {
          onPlayTrack(trackToPlay);
        }
      } else {
        setIsBroadcasting(true);
      }
    }
  };

  const handleRegenerateRoom = () => {
    if (isBroadcasting) return;
    setRoomId(regenerateLocalRoomId());
  };

  const handleNextTrack = () => {
    if (broadcastQueue.length === 0) return;
    const nextIdx = (queueIndex + 1) % broadcastQueue.length;
    onSetQueueIndex(nextIdx);
    onPlayTrack(broadcastQueue[nextIdx]);
  };

  const handleShuffleQueue = () => {
    const shuffled = [...broadcastQueue].sort(() => Math.random() - 0.5);
    onSetBroadcastQueue(shuffled);
    onSetQueueIndex(0);
    if (shuffled.length > 0 && isBroadcasting) {
      onPlayTrack(shuffled[0]);
    }
  };

  const handleAddAllShares = () => {
    onSetBroadcastQueue(shares);
    onSetQueueIndex(0);
  };

  const getFilteredFolderTracks = (): Track[] => {
    const list = selectedFolder === '__ALL__' ? shares : shares.filter((t) => (t.folder || '') === selectedFolder);
    return [...list].sort((a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true, sensitivity: 'base' }));
  };

  const handleLoadFolder = () => {
    const tracks = getFilteredFolderTracks();
    onSetBroadcastQueue(tracks);
    onSetQueueIndex(0);
    if (tracks.length > 0 && isBroadcasting && sourceMode === 'playlist') {
      onPlayTrack(tracks[0]);
    }
  };

  const handleAppendFolder = () => {
    const tracks = getFilteredFolderTracks();
    if (tracks.length === 0) return;
    onSetBroadcastQueue((prev) => [...prev, ...tracks]);
  };

  const handleRemoveFromQueue = (index: number) => {
    const nextQueue = broadcastQueue.filter((_, i) => i !== index);
    onSetBroadcastQueue(nextQueue);
    if (nextQueue.length === 0) {
      onSetQueueIndex(0);
      return;
    }
    if (index === queueIndex) {
      const nextIdx = index < nextQueue.length ? index : 0;
      onSetQueueIndex(nextIdx);
      if (isBroadcasting) onPlayTrack(nextQueue[nextIdx]);
    } else if (index < queueIndex) {
      onSetQueueIndex(queueIndex - 1);
    }
  };

  const handleCopyLink = () => {
    navigator.clipboard.writeText(radioPermalink);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2500);
  };

  const formatSeconds = (sec: number) => {
    const hrs = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (hrs > 0) {
      return `${hrs}:${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
    }
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  return (
    <div className="flex-1 flex flex-col bg-neutral-950 overflow-hidden font-sans">
      <StationHeader
        icon={Radio}
        active={isBroadcasting}
        title={stationName}
        badge={isBroadcasting ? 'ON AIR' : 'STANDBY'}
        onSettings={() => setIsEditingSettings(!isEditingSettings)}
        meta={[
          <>DJ: <b className="text-emerald-400">@{djName}</b></>,
          <span className="text-neutral-300">{genre}</span>,
          <span title={`Room ID: ${roomId}`}>Room: {roomId}</span>,
        ]}
        stats={
          isBroadcasting
            ? [
                { label: 'Live Uptime', value: <span className="text-neutral-200">{formatSeconds(uptimeSeconds)}</span> },
                { label: 'Listeners', value: <span className="text-emerald-400">👥 {listenersCount}</span> },
                {
                  label: 'Ring Slot',
                  value: (
                    <span className="text-amber-400 flex items-center gap-1">
                      <Layers className="w-3 h-3" />
                      Slot #{ringSlot}/3
                    </span>
                  ),
                },
              ]
            : []
        }
        action={
          <button
            onClick={handleToggleBroadcast}
            className={`px-5 py-2.5 rounded-lg font-mono text-xs font-bold flex items-center gap-2 transition-all cursor-pointer shadow-lg ${
              isBroadcasting
                ? 'bg-rose-600 hover:bg-rose-500 text-white shadow-rose-900/30'
                : 'bg-emerald-600 hover:bg-emerald-500 text-neutral-950 shadow-emerald-950/40'
            }`}
          >
            {isBroadcasting ? (
              <>
                <Square className="w-4 h-4 fill-current" />
                Stop Broadcast
              </>
            ) : (
              <>
                <Play className="w-4 h-4 fill-current" />
                Start Broadcast
              </>
            )}
          </button>
        }
      >
        {transmittingSilence && (
          <div
            role="alert"
            className="max-w-6xl mx-auto mt-4 px-4 py-2.5 flex items-center gap-2 bg-amber-950/60 border border-amber-500/60 rounded-lg text-xs font-mono text-amber-300"
          >
            <TriangleAlert className="w-4 h-4 shrink-0" />
            Only silence is being transmitted: the source's peak level is 0. Check that something is playing
            and the audio source is connected.
          </div>
        )}

        {/* Station Settings Inline Drawer */}
        {isEditingSettings && (
          <div className="max-w-6xl mx-auto mt-4 p-4 bg-neutral-950/90 border border-neutral-800 rounded-lg grid grid-cols-1 md:grid-cols-3 gap-3 text-xs font-mono">
            <div>
              <label className="text-neutral-400 block mb-1">Station Name</label>
              <input
                type="text"
                value={stationName}
                onChange={(e) => setStationName(e.target.value)}
                className="w-full bg-neutral-900 border border-neutral-700 rounded px-2.5 py-1.5 text-neutral-100 focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="text-neutral-400 block mb-1">Musical Genre / Vibe</label>
              <input
                type="text"
                value={genre}
                onChange={(e) => setGenre(e.target.value)}
                className="w-full bg-neutral-900 border border-neutral-700 rounded px-2.5 py-1.5 text-neutral-100 focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="text-neutral-400 block mb-1">DJ Handle (Viso Persona)</label>
              <input
                type="text"
                value={djName}
                onChange={(e) => changeDjName(e.target.value)}
                className="w-full bg-neutral-900 border border-neutral-700 rounded px-2.5 py-1.5 text-neutral-100 focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>
        )}
      </StationHeader>

      {/* Main Radio Dashboard Content */}
      <div className="flex-1 overflow-y-auto p-4 md:p-6">
        <div className="max-w-6xl mx-auto grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Left 2 Cols: On-Air Status & Now Playing */}
          <div className="lg:col-span-2 flex flex-col gap-5">
            {/* Broadcast Audio Source Selector */}
            <div className="bg-neutral-900/90 border border-neutral-800 rounded-xl p-4 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <span className="text-xs font-mono text-neutral-400 uppercase font-semibold">
                  Audio Source
                </span>
                <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                  {(
                    [
                      { id: 'playlist', label: 'Playlist', icon: Disc3 },
                      { id: 'mic', label: 'Mic / Line-In', icon: Mic },
                      { id: 'system', label: 'System Audio', icon: MonitorSpeaker },
                      { id: 'url', label: 'Stream URL', icon: Link2 },
                    ] as const
                  ).map(({ id, label, icon: Icon }) => (
                    <button
                      key={id}
                      onClick={() => {
                        setSourceError(null);
                        if (id === 'playlist') stopExternalSource();
                        onSourceModeChange(id);
                      }}
                      className={`px-2.5 py-1 rounded flex items-center gap-1.5 transition-colors cursor-pointer ${
                        sourceMode === id
                          ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/50 font-semibold'
                          : 'bg-neutral-950 text-neutral-400 border border-neutral-800 hover:text-neutral-200'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5" />
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {sourceMode === 'playlist' && (
                <div className="bg-neutral-950/70 border border-neutral-800 rounded-lg p-3 space-y-3 font-mono text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Mic className={`w-3.5 h-3.5 ${isTalkingOver ? 'text-rose-400 animate-pulse' : talkMicArmed ? 'text-emerald-400' : 'text-neutral-500'}`} />
                      <span className="text-[11px] font-bold uppercase text-neutral-300">DJ Mic Talkover</span>
                      {isTalkingOver ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/20 text-rose-400 border border-rose-500/50 animate-pulse">
                          <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                          ON MIC
                        </span>
                      ) : talkMicArmed ? (
                        <span
                          title={talkMicLabel || 'Microphone armed'}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-400 border border-emerald-500/40"
                        >
                          ARMED
                        </span>
                      ) : null}
                    </div>
                    <label
                      className="flex items-center gap-1.5 text-[11px] text-neutral-400 cursor-pointer select-none"
                      title="Echo cancellation & noise suppression (turn off for studio mic in headphones)"
                    >
                      <input
                        type="checkbox"
                        checked={voiceProcessing}
                        onChange={(e) => handleToggleVoiceProcessing(e.target.checked)}
                        className="accent-emerald-500"
                      />
                      Voice FX
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={talkMicDeviceId}
                      onChange={(e) => handleSelectTalkMic(e.target.value)}
                      onFocus={() => void refreshAudioDevices()}
                      aria-label="Talkover microphone"
                      className="flex-1 min-w-[160px] bg-neutral-900 border border-neutral-800 rounded px-2.5 py-1.5 text-neutral-200"
                    >
                      <option value="">Default Microphone</option>
                      {audioDevices.map((d) => (
                        <option key={d.deviceId} value={d.deviceId}>
                          {d.label || `Input (${d.deviceId.slice(0, 8)})`}
                        </option>
                      ))}
                    </select>
                    {talkMicArmed ? (
                      <button
                        type="button"
                        onClick={handleDisarmTalkMic}
                        className="px-3 py-1.5 bg-neutral-800 hover:bg-neutral-700 text-neutral-200 border border-neutral-700 font-semibold rounded flex items-center gap-1.5 cursor-pointer shrink-0"
                      >
                        <MicOff className="w-3.5 h-3.5" />
                        Disconnect
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleArmTalkMic()}
                        className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-neutral-950 font-bold rounded flex items-center gap-1.5 cursor-pointer shrink-0"
                      >
                        <Mic className="w-3.5 h-3.5" />
                        Arm Mic
                      </button>
                    )}
                  </div>

                  {talkMicArmed && (
                    <div className="h-1.5 w-full bg-neutral-900 rounded-full overflow-hidden border border-neutral-800/80" aria-label="Microphone level">
                      <div
                        className={`h-full transition-[width] duration-75 ${
                          micMeterLevel > 0.85 ? 'bg-rose-500' : micMeterLevel > 0.6 ? 'bg-amber-400' : 'bg-emerald-400'
                        }`}
                        style={{ width: `${Math.round(micMeterLevel * 100)}%` }}
                      />
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onPointerDown={handlePttPointerDown}
                      onPointerUp={handlePttPointerUp}
                      onPointerCancel={handlePttPointerUp}
                      onLostPointerCapture={handlePttPointerUp}
                      className={`flex-1 min-w-[140px] px-3 py-2 rounded-lg font-bold flex items-center justify-center gap-2 select-none touch-none transition-all cursor-pointer border ${
                        pttHeld && talkMicArmed
                          ? 'bg-rose-600 border-rose-400 text-white shadow-[0_0_20px_rgba(244,63,94,0.4)]'
                          : 'bg-neutral-900 hover:bg-neutral-800 border-neutral-700 text-neutral-200'
                      }`}
                    >
                      <Mic className="w-3.5 h-3.5" />
                      Hold to Talk (T)
                    </button>
                    <button
                      type="button"
                      onClick={handleToggleMicLatch}
                      className={`flex-1 min-w-[140px] px-3 py-2 rounded-lg font-bold flex items-center justify-center gap-2 transition-all cursor-pointer border ${
                        micLatched && talkMicArmed
                          ? 'bg-rose-600 border-rose-400 text-white shadow-[0_0_20px_rgba(244,63,94,0.4)]'
                          : 'bg-neutral-900 hover:bg-neutral-800 border-neutral-700 text-neutral-200'
                      }`}
                    >
                      {micLatched && talkMicArmed ? <Mic className="w-3.5 h-3.5 animate-pulse" /> : <MicOff className="w-3.5 h-3.5" />}
                      Mic On Air
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <label className="space-y-1">
                      <div className="flex items-center justify-between text-[11px] text-neutral-400">
                        <span>Music Bed</span>
                        <span className="text-neutral-200">{Math.round(duckLevel * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min="0"
                        max="0.6"
                        step="0.05"
                        value={duckLevel}
                        onChange={(e) => setDuckLevel(Number(e.target.value))}
                        className="w-full h-1 bg-neutral-800 accent-emerald-500 cursor-pointer"
                      />
                    </label>
                    <label className="space-y-1">
                      <div className="flex items-center justify-between text-[11px] text-neutral-400">
                        <span>Mic Gain</span>
                        <span className="text-neutral-200">{Math.round(micGain * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min="0.5"
                        max="2.0"
                        step="0.05"
                        value={micGain}
                        onChange={(e) => setMicGain(Number(e.target.value))}
                        className="w-full h-1 bg-neutral-800 accent-rose-500 cursor-pointer"
                      />
                    </label>
                  </div>

                  {talkMicError && (
                    <div className="text-[11px] text-rose-400">{talkMicError}</div>
                  )}
                </div>
              )}

              {sourceMode === 'mic' && (
                <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                  <select
                    value={selectedDeviceId}
                    onChange={(e) => setSelectedDeviceId(e.target.value)}
                    className="flex-1 min-w-[180px] bg-neutral-950 border border-neutral-800 rounded px-2.5 py-1.5 text-neutral-200"
                  >
                    {audioDevices.length === 0 && <option value="">Default Audio Input</option>}
                    {audioDevices.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label || `Input (${d.deviceId.slice(0, 8)})`}
                      </option>
                    ))}
                  </select>
                  <button
                    onClick={() => void handleConnectMic(selectedDeviceId || undefined)}
                    className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-neutral-950 font-bold rounded cursor-pointer"
                  >
                    Connect Input
                  </button>
                </div>
              )}

              {sourceMode === 'system' && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
                  {nativeSystemAudio ? (
                    <select
                      value={selectedOutput}
                      onChange={(e) => setSelectedOutput(e.target.value)}
                      onFocus={() => void refreshOutputDevices()}
                      className="flex-1 min-w-[180px] bg-neutral-950 border border-neutral-800 rounded px-2.5 py-1.5 text-neutral-200"
                    >
                      <option value="">Default Audio Output</option>
                      {outputDevices.map((d) => (
                        <option key={d.name} value={d.name}>
                          {d.description}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="text-neutral-400">
                      Capture audio from another app or system output (enable "Share audio" in the picker).
                    </span>
                  )}
                  <button
                    onClick={() => void handleConnectSystemAudio()}
                    className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-neutral-950 font-bold rounded shrink-0 cursor-pointer"
                  >
                    Capture System Audio
                  </button>
                </div>
              )}

              {sourceMode === 'url' && (
                <div className="flex items-center gap-2 text-xs font-mono">
                  <input
                    type="text"
                    value={externalUrl}
                    onChange={(e) => setExternalUrl(e.target.value)}
                    placeholder="https://stream.example.com/radio.mp3 (CORS-enabled Icecast/HTTP)"
                    className="flex-1 bg-neutral-950 border border-neutral-800 rounded px-2.5 py-1.5 text-neutral-200 placeholder:text-neutral-600"
                  />
                  <button
                    onClick={() => void handleConnectUrl()}
                    className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-neutral-950 font-bold rounded cursor-pointer"
                  >
                    Load Stream
                  </button>
                </div>
              )}

              {sourceStatus && (
                <div className="mt-2 text-[11px] font-mono text-emerald-400">{sourceStatus}</div>
              )}
              {sourceError && (
                <div className="mt-2 text-[11px] font-mono text-rose-400">{sourceError}</div>
              )}
            </div>

            {/* On-Air Live Player Card */}
            <div className="bg-neutral-900/90 border border-neutral-800 rounded-xl p-5 shadow-sm">
              <div className="flex items-center justify-between mb-4">
                <span className="text-xs font-mono text-neutral-400 flex items-center gap-1.5 uppercase font-semibold">
                  <Activity className="w-3.5 h-3.5 text-emerald-400" />
                  Currently Transmitting
                </span>
                {isBroadcasting && (
                  <span className="text-[11px] font-mono text-neutral-400 flex items-center gap-1.5">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                    Heartbeat: {lastHeartbeatSecsAgo}s ago
                  </span>
                )}
              </div>

              {currentBroadcastTrack ? (
                <div className="flex flex-col sm:flex-row items-center gap-5">
                  <div className="w-24 h-24 sm:w-28 sm:h-28 rounded-lg bg-neutral-800 border border-neutral-700/80 flex items-center justify-center shrink-0 shadow-inner relative overflow-hidden">
                    <Disc3
                      className={`w-12 h-12 text-emerald-400 ${
                        isBroadcasting && isPlaying ? 'animate-spin' : ''
                      }`}
                      style={{ animationDuration: '4s' }}
                    />
                    {isBroadcasting && (
                      <div className="absolute inset-0 bg-emerald-500/5 pointer-events-none" />
                    )}
                  </div>

                  <div className="flex-1 truncate w-full text-center sm:text-left">
                    <div className="text-lg font-bold text-neutral-100 truncate">
                      {currentBroadcastTrack.title}
                    </div>
                    <div className="text-sm font-medium text-emerald-400 truncate mt-0.5">
                      {currentBroadcastTrack.artist}
                    </div>
                    <div className="text-xs text-neutral-400 truncate mt-1">
                      {currentBroadcastTrack.album} {currentBroadcastTrack.year ? `(${currentBroadcastTrack.year})` : ''}
                    </div>

                    <div className="flex flex-wrap items-center justify-center sm:justify-start gap-1.5 mt-3">
                      <span className="px-2 py-0.5 bg-neutral-800 text-neutral-300 rounded text-[10px] font-mono font-semibold">
                        {currentBroadcastTrack.format}
                      </span>
                      {currentBroadcastTrack.bitrate_kbps && (
                        <span className="px-2 py-0.5 bg-neutral-800 text-neutral-400 rounded text-[10px] font-mono">
                          {currentBroadcastTrack.bitrate_kbps} kbps
                        </span>
                      )}
                      <span className="px-2 py-0.5 bg-neutral-800 text-neutral-400 rounded text-[10px] font-mono">
                        {formatSeconds(currentBroadcastTrack.duration_secs)}
                      </span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="text-center py-8 text-neutral-500 font-mono text-xs">
                  No tracks queued in broadcast deck. Add shared music below to start your radio.
                </div>
              )}

              {/* Animated Waveform Equalizer when live */}
              {isBroadcasting && (
                <div className="mt-5 pt-4 border-t border-neutral-800 flex items-center justify-between gap-1 h-9 px-2">
                  {[40, 75, 25, 90, 60, 30, 85, 45, 100, 70, 35, 95, 50, 80, 65, 30, 85, 45, 90, 60, 25, 75, 40].map(
                    (height, i) => (
                      <span
                        key={i}
                        className="flex-1 bg-emerald-400/80 rounded-full transition-all duration-300"
                        style={{
                          height: `${Math.max(15, (height * (isPlaying ? 1 : 0.2)))}%`,
                          animationDelay: `${i * 0.08}s`,
                        }}
                      />
                    )
                  )}
                </div>
              )}

              {/* Next Up Info */}
              {broadcastQueue.length > 1 && (
                <div className="mt-4 pt-3 border-t border-neutral-800/60 flex items-center justify-between text-xs font-mono">
                  <div className="text-neutral-400 truncate">
                    <span className="text-neutral-500 uppercase text-[10px] font-semibold mr-2">Next Up:</span>
                    <span className="text-neutral-200">
                      {broadcastQueue[(queueIndex + 1) % broadcastQueue.length]?.artist} -{' '}
                      {broadcastQueue[(queueIndex + 1) % broadcastQueue.length]?.title}
                    </span>
                  </div>
                  <button
                    onClick={handleNextTrack}
                    className="flex items-center gap-1 text-emerald-400 hover:text-emerald-300 font-semibold cursor-pointer shrink-0 ml-3"
                  >
                    <SkipForward className="w-3.5 h-3.5" />
                    Skip
                  </button>
                </div>
              )}
            </div>

            {/* Liner Notes Card (on-air track/folder descriptions + inline editor + user guide) */}
            {sourceMode === 'playlist' && (
              <div className="bg-neutral-900/90 border border-neutral-800 rounded-xl p-4 shadow-sm space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <BookOpen className="w-3.5 h-3.5 text-cyan-400" />
                    <span className="text-xs font-mono text-neutral-300 uppercase font-semibold">
                      Liner Notes
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                    <label
                      className="flex items-center gap-1.5 text-neutral-400 cursor-pointer select-none"
                      title="Stream track and folder descriptions to listeners"
                    >
                      <input
                        type="checkbox"
                        checked={sendNotes}
                        onChange={(e) => setSendNotes(e.target.checked)}
                        className="accent-cyan-500"
                      />
                      Send to listeners
                    </label>
                    <button
                      type="button"
                      onClick={() => setShowNotesGuide((v) => !v)}
                      className={`px-2 py-0.5 rounded border inline-flex items-center gap-1 cursor-pointer transition-colors ${
                        showNotesGuide
                          ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/50'
                          : 'bg-neutral-950 text-neutral-400 border-neutral-800 hover:text-neutral-200'
                      }`}
                    >
                      <HelpCircle className="w-3 h-3" />
                      Guide
                    </button>
                  </div>
                </div>

                {showNotesGuide && (
                  <div className="bg-neutral-950/90 border border-cyan-900/50 rounded-lg p-3 text-[11px] text-neutral-300 space-y-1.5 leading-relaxed">
                    <div className="font-mono font-bold text-cyan-400">How Liner Notes work</div>
                    <ul className="list-disc pl-4 space-y-1 text-neutral-400">
                      <li>
                        <b className="text-neutral-200">Edit inside Spore:</b> click <b className="text-neutral-200">Edit / Add Note</b> below (for Track or Folder/Playlist) or edit any track from <b className="text-neutral-200">Shares → Edit (pencil)</b>. Notes are saved as sidecar <code className="text-cyan-300">.description</code> files without modifying audio files or hashes.
                      </li>
                      <li>
                        <b className="text-neutral-200">Sidecar files on disk (yt-dlp compatible):</b> place <code className="text-cyan-300">&lt;track-name&gt;.description</code> (or <code className="text-cyan-300">.txt</code> / <code className="text-cyan-300">.nfo</code> / <code className="text-cyan-300">.md</code>) next to the audio file. Embedded ID3/Vorbis <code className="text-cyan-300">Comment</code> tags are used as fallback.
                      </li>
                      <li>
                        <b className="text-neutral-200">Folder / Playlist notes:</b> add <code className="text-cyan-300">_descrizione playlist.description</code>, <code className="text-cyan-300">playlist.description</code>, <code className="text-cyan-300">description.txt</code>, or <code className="text-cyan-300">README.txt</code> inside the album folder. Files under 4 visible chars are skipped automatically.
                      </li>
                      <li>
                        <b className="text-neutral-200">Folder episodes:</b> use the <b className="text-neutral-200">Folder</b> picker in Broadcast Queue to load an album/genre folder in track order.
                      </li>
                    </ul>
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 font-mono text-[11px]">
                  <div className="flex items-center bg-neutral-950 border border-neutral-800 rounded-md p-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        setNotesTab('track');
                        setEditingNotesTab(null);
                      }}
                      className={`px-2.5 py-1 rounded flex items-center gap-1.5 cursor-pointer transition-colors ${
                        notesTab === 'track' ? 'bg-cyan-500/20 text-cyan-300 font-semibold' : 'text-neutral-400 hover:text-neutral-200'
                      }`}
                    >
                      Track Note
                      {activeNotes?.track_notes && <span className="w-1.5 h-1.5 rounded-full bg-cyan-400" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setNotesTab('playlist');
                        setEditingNotesTab(null);
                      }}
                      className={`px-2.5 py-1 rounded flex items-center gap-1.5 cursor-pointer transition-colors max-w-[200px] ${
                        notesTab === 'playlist' ? 'bg-cyan-500/20 text-cyan-300 font-semibold' : 'text-neutral-400 hover:text-neutral-200'
                      }`}
                    >
                      <span className="truncate">{activeDeckTrack?.folder || 'Folder'}</span>
                      {activeNotes?.playlist_notes && <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0" />}
                    </button>
                  </div>

                  {editingNotesTab === null && (
                    <button
                      type="button"
                      onClick={() => handleStartEditNote(notesTab)}
                      disabled={!activeDeckTrack || !activeNotes}
                      className="px-2.5 py-1 rounded bg-neutral-800 hover:bg-neutral-700 disabled:opacity-40 disabled:cursor-not-allowed text-neutral-200 border border-neutral-700 inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Pencil className="w-3 h-3" />
                      Edit / Add Note
                    </button>
                  )}
                </div>

                {editingNotesTab !== null ? (
                  <div className="space-y-2">
                    <div className="text-[10px] font-mono text-neutral-500 truncate">
                      Target: {editingNotesTab === 'track' ? activeNotes?.track_sidecar_path : activeNotes?.playlist_sidecar_path}
                    </div>
                    <textarea
                      value={noteDraft}
                      onChange={(e) => setNoteDraft(e.target.value.slice(0, META_NOTES_MAX))}
                      rows={5}
                      placeholder={
                        editingNotesTab === 'track'
                          ? 'Write track liner notes, recording history, credits… (leave empty to remove file)'
                          : 'Write album / episode description for listeners… (leave empty to remove file)'
                      }
                      className="w-full bg-neutral-950 border border-neutral-700 rounded-lg px-3 py-2 text-xs text-neutral-100 font-sans leading-relaxed focus:outline-none focus:border-cyan-500 resize-y"
                    />
                    <div className="flex items-center justify-between text-[11px] font-mono">
                      <span className="text-neutral-500">{noteDraft.length} / {META_NOTES_MAX}</span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingNotesTab(null)}
                          className="px-2.5 py-1 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-300 inline-flex items-center gap-1 cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSaveNote()}
                          disabled={isSavingNote}
                          className="px-3 py-1 rounded bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-neutral-950 font-bold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Save className="w-3 h-3" />
                          {isSavingNote ? 'Saving…' : 'Save to Disk'}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="bg-neutral-950/60 border border-neutral-800/80 rounded-lg p-3 space-y-1.5">
                    {(() => {
                      const sourceLabel = notesTab === 'track' ? activeNotes?.track_source : activeNotes?.playlist_source;
                      const text = notesTab === 'track' ? activeNotes?.track_notes : activeNotes?.playlist_notes;
                      if (!activeDeckTrack) {
                        return <div className="text-[11px] text-neutral-500 font-mono">Select or queue a track to preview and edit liner notes.</div>;
                      }
                      if (!text) {
                        return (
                          <div className="text-[11px] text-neutral-500 font-sans">
                            No {notesTab === 'track' ? 'track' : 'folder/playlist'} note found. Click <b>Edit / Add Note</b> to create one, or click <b>Guide</b> for sidecar file naming.
                          </div>
                        );
                      }
                      return (
                        <>
                          {sourceLabel && (
                            <div className="text-[10px] font-mono text-neutral-500 truncate">Source: {sourceLabel}</div>
                          )}
                          <div className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words text-xs text-neutral-300 leading-relaxed font-sans pr-1">
                            {text}
                          </div>
                        </>
                      );
                    })()}
                  </div>
                )}

                {noteStatus && <div className="text-[11px] font-mono text-emerald-400">{noteStatus}</div>}
                {noteError && <div className="text-[11px] font-mono text-rose-400">{noteError}</div>}
              </div>
            )}

            {/* Radica & Freenet Ecosystem Integration Card */}
            {/* Freenet 1-Click Share Link & Live Status */}
            <div className="bg-gradient-to-br from-emerald-950/30 to-neutral-900 border border-emerald-900/40 rounded-xl p-5">
              <div className="flex items-center justify-between mb-2">
                <h3 className="font-mono text-xs font-bold text-emerald-400 flex items-center gap-2">
                  <Share2 className="w-4 h-4" />
                  Share Radio Link (Freenet P2P)
                </h3>
                <span
                  className={`text-[10px] font-mono px-2 py-0.5 rounded border ${
                    freenetError
                      ? 'bg-rose-950/80 text-rose-400 border-rose-800/80'
                      : 'bg-emerald-950 text-emerald-400 border-emerald-800/80'
                  }`}
                >
                  {freenetError ? 'Offline / Error' : freenetStatus ? freenetStatus : isBroadcasting ? 'Starting…' : 'Ready'}
                </span>
              </div>

              <p className="text-xs text-neutral-300 leading-relaxed mb-4">
                Click <b className="text-emerald-400">Start Broadcast</b> above and share this link (also works on Radica).
                Anyone with Spore + Freenet who pastes this link will tune in automatically — no invite/answer codes needed.
              </p>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <div className="flex-1 bg-neutral-950 border border-neutral-800 rounded-lg px-3 py-2 font-mono text-xs text-neutral-200 truncate select-all">
                  {radioPermalink}
                </div>
                <button
                  onClick={handleCopyLink}
                  className={`px-4 py-2 rounded-lg font-mono text-xs font-semibold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                    copiedLink
                      ? 'bg-emerald-500 text-neutral-950'
                      : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-100 border border-neutral-700'
                  }`}
                >
                  {copiedLink ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      Copied!
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      Copy Link
                    </>
                  )}
                </button>
                <label className="flex items-center gap-1.5 px-2 text-xs font-mono text-neutral-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={listInLobby}
                    onChange={(e) => setListInLobby(e.target.checked)}
                    className="accent-rose-500"
                  />
                  List in #lobby
                </label>
                <label
                  className="flex items-center gap-1.5 px-2 text-xs font-mono text-neutral-300 cursor-pointer select-none"
                  title={`List this station on ${hubUrl}, where people without Spore can find it`}
                >
                  <input
                    type="checkbox"
                    checked={listOnHub}
                    onChange={(e) => setListOnHub(e.target.checked)}
                    className="accent-rose-500"
                  />
                  List on SporeFM
                </label>
                {!isBroadcasting && (
                  <button
                    onClick={handleRegenerateRoom}
                    title="Generate a new room link"
                    className="px-2.5 py-2 rounded-lg font-mono text-xs bg-neutral-800 hover:bg-neutral-700 text-neutral-300 border border-neutral-700 flex items-center justify-center cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {freenetError && (
                <p className="mt-3 text-xs text-rose-400 font-mono">{freenetError}</p>
              )}

              {peers.length > 0 && (
                <div className="mt-3 pt-3 border-t border-neutral-800/80 space-y-1">
                  {peers.map((p, i) => (
                    <div key={p.id} className="flex items-center justify-between text-[11px] font-mono text-neutral-400">
                      {p.peer !== undefined ? (
                        <span title={p.peer}>
                          {shortPeer(p.peer)}{' '}
                          <span className="text-neutral-500">{p.relayed ? 'via relay' : 'direct'}</span>
                        </span>
                      ) : (
                        <span>Listener #{i + 1}</span>
                      )}
                      <span
                        className={
                          p.state === 'connected'
                            ? 'text-emerald-400'
                            : p.state === 'failed' || p.state === 'closed' || p.state === 'disconnected'
                              ? 'text-rose-400'
                              : 'text-amber-400'
                        }
                      >
                        {p.state}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Optional Manual WebRTC Fallback (without Freenet) */}
            <details className="bg-neutral-900/50 border border-neutral-800/80 rounded-xl p-4 text-xs">
              <summary className="font-mono font-semibold text-neutral-400 hover:text-neutral-200 cursor-pointer select-none">
                Advanced: Manual WebRTC Invite (without Freenet)
              </summary>
              <div className="mt-4 space-y-4">
                <div>
                  <div className="font-mono text-[11px] font-bold text-neutral-300 mb-2">Broadcaster: Generate Invite Code</div>
                  {!isBroadcasting ? (
                    <p className="text-xs text-neutral-500 font-mono">Start broadcasting above first.</p>
                  ) : (
                    <div className="space-y-2">
                      <button
                        onClick={handleGenerateInvite}
                        className="px-3 py-1.5 rounded-lg font-mono text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-neutral-950 cursor-pointer"
                      >
                        Generate Invite Code
                      </button>
                      {inviteError && <p className="text-xs text-rose-400 font-mono">{inviteError}</p>}
                      {pendingInvite && (
                        <div className="space-y-2">
                          <div className="flex items-center gap-2">
                            <textarea
                              readOnly
                              value={pendingInvite.code}
                              rows={2}
                              className="flex-1 bg-neutral-950 border border-neutral-800 rounded-lg px-3 py-2 font-mono text-[10px] text-neutral-400 resize-none"
                            />
                            <button
                              onClick={handleCopyInviteCode}
                              className="px-3 py-2 rounded-lg font-mono text-xs bg-neutral-800 hover:bg-neutral-700 text-neutral-100 border border-neutral-700 flex items-center gap-1.5 shrink-0 cursor-pointer"
                            >
                              {inviteCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                              {inviteCopied ? 'Copied' : 'Copy'}
                            </button>
                          </div>
                          {inviteNeedsAnswer(pendingInvite.code) ? (
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              value={pendingAnswerInput}
                              onChange={(e) => setPendingAnswerInput(e.target.value)}
                              placeholder="Paste their answer code here…"
                              className="flex-1 bg-neutral-950 border border-neutral-800 rounded-lg px-3 py-2 font-mono text-xs text-neutral-100 focus:outline-none focus:border-emerald-500"
                            />
                            <button
                              onClick={handleCompleteInvite}
                              disabled={!pendingAnswerInput.trim()}
                              className="px-3 py-2 rounded-lg font-mono text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-neutral-950 shrink-0 cursor-pointer"
                            >
                              Connect
                            </button>
                          </div>
                          ) : (
                            <p className="text-[11px] font-mono text-neutral-400">
                              libp2p station invite: anyone with it can tune in, no answer code needed. Listeners show up above.
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>

              </div>
            </details>
          </div>

          {/* Right Col: Playlist / Broadcast Queue */}
          <div className="bg-neutral-900/90 border border-neutral-800 rounded-xl p-4 flex flex-col h-[520px]">
            <div className="flex items-center justify-between pb-3 border-b border-neutral-800 mb-3">
              <div>
                <h3 className="font-mono text-xs font-bold text-neutral-200 uppercase">
                  Broadcast Queue
                </h3>
                <span className="text-[11px] font-mono text-neutral-400">
                  {broadcastQueue.length} tracks queued
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  onClick={handleShuffleQueue}
                  title="Shuffle queue"
                  className="p-1.5 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-300 transition-colors"
                >
                  <Shuffle className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={handleAddAllShares}
                  title="Queue all shared music"
                  className="px-2 py-1 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-300 font-mono text-[10px] flex items-center gap-1 transition-colors"
                >
                  <ListPlus className="w-3.5 h-3.5" />
                  All Shares
                </button>
              </div>
            </div>

            {folderGroups.length > 0 && (
              <div className="flex items-center gap-1.5 mb-3 font-mono text-[11px]">
                <FolderOpen className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <select
                  value={selectedFolder}
                  onChange={(e) => setSelectedFolder(e.target.value)}
                  aria-label="Filter queue by folder"
                  className="flex-1 min-w-0 bg-neutral-950 border border-neutral-800 rounded px-2 py-1 text-neutral-200 truncate"
                >
                  <option value="__ALL__">All Shares ({shares.length})</option>
                  {folderGroups.map((g) => (
                    <option key={g.key || '__ROOT__'} value={g.key}>
                      {g.label} ({g.count})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={handleLoadFolder}
                  title="Replace queue with selected folder in filename order"
                  className="px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-neutral-950 font-bold text-[10px] cursor-pointer shrink-0"
                >
                  Load
                </button>
                <button
                  type="button"
                  onClick={handleAppendFolder}
                  title="Append selected folder to queue"
                  className="px-2 py-1 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-200 border border-neutral-700 text-[10px] cursor-pointer shrink-0"
                >
                  + Add
                </button>
              </div>
            )}

            {/* Queue List */}
            <div ref={queueScrollRef} className="flex-1 overflow-y-auto pr-1 font-mono text-xs">
              <div className="relative w-full" style={{ height: queueVirtualizer.getTotalSize() }}>
              {queueVirtualizer.getVirtualItems().map(({ index: idx, start }) => {
                const t = broadcastQueue[idx];
                const isCurrent = idx === queueIndex;
                return (
                  <div
                    key={`${t.blake3_hash}-${idx}`}
                    data-index={idx}
                    ref={queueVirtualizer.measureElement}
                    className="absolute left-0 top-0 w-full pb-1"
                    style={{ transform: `translateY(${start}px)` }}
                  >
                  <div
                    className={`p-2.5 rounded-lg flex items-center justify-between gap-2 border transition-colors ${
                      isCurrent
                        ? 'bg-emerald-950/40 border-emerald-800/80 text-emerald-200'
                        : 'bg-neutral-950/50 border-neutral-800/60 hover:bg-neutral-800/40 text-neutral-300'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 truncate">
                      <span className="text-[10px] text-neutral-500 w-4 text-right">
                        {idx + 1}
                      </span>
                      {isCurrent && isBroadcasting ? (
                        <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping shrink-0" />
                      ) : (
                        <button
                          onClick={() => {
                            onSetQueueIndex(idx);
                            onPlayTrack(t);
                          }}
                          className="text-neutral-400 hover:text-emerald-400 shrink-0"
                          title="Jump to track"
                        >
                          <Play className="w-3 h-3 fill-current" />
                        </button>
                      )}
                      <div className="truncate">
                        <div className="truncate font-semibold text-neutral-100">
                          {t.title}
                        </div>
                        <div className="truncate text-[10px] text-neutral-400">
                          {t.artist}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-[10px] text-neutral-500">
                        {formatSeconds(t.duration_secs)}
                      </span>
                      <button
                        onClick={() => handleRemoveFromQueue(idx)}
                        title="Remove from queue"
                        className="text-neutral-500 hover:text-rose-400 transition-colors p-1"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                  </div>
                );
              })}
              </div>

              {broadcastQueue.length === 0 && (
                <div className="text-center py-12 text-neutral-500 text-xs">
                  Queue is empty. Click "All Shares" above to load your music library into the deck.
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};