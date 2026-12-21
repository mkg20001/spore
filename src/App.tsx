import { useState, useEffect, useRef } from 'react';
import { Search, ArrowDownUp, HardDrive, Radio, Shield, Settings, MessageSquare, Headphones } from 'lucide-react';
import { SettingsView } from './components/SettingsView';
import { invoke } from '@tauri-apps/api/core';
import { getCurrent, onOpenUrl } from '@tauri-apps/plugin-deep-link';
import { Track, SearchResult, TransferItem, isAudioTrack, relPath } from './types';
import { SearchView } from './components/SearchView';
import { TransfersView } from './components/TransfersView';
import { MySharesView } from './components/MySharesView';
import { RadioView } from './components/RadioView';
import { ListenView } from './components/ListenView';
import { NetworkStatus } from './components/NetworkStatus';
import { FreenetOfflineBanner } from './components/FreenetOfflineBanner';
import { ChatView } from './components/ChatView';
import { useChatAlerts } from './lib/useChatAlerts';
import { AudioPlayerBar } from './components/AudioPlayerBar';
import { BrowseSharesModal } from './components/BrowseSharesModal';
import type { RadioBroadcastMixer } from './lib/radioMixer';
import {
  FreenetP2pNode,
  PeerInfo,
  fetchNetworkCatalogs,
  getOrCreatePeerId,
  getStoredFreenetUrl,
  getStoredUsername,
  publishCatalogToFreenet,
  setStoredUsername,
} from './lib/freenetP2p';

// Old location of the library; migrated once into the Rust-managed library.json.
const LEGACY_SHARES_KEY = 'spore_shares_v1';

export function App() {
  const [activeTab, setActiveTab] = useState<'search' | 'transfers' | 'shares' | 'radio' | 'chat' | 'settings'>('shares');
  const [lobbyListenLink, setLobbyListenLink] = useState<string>();
  const [radioSubTab, setRadioSubTab] = useState<'broadcast' | 'listen'>('broadcast');
  const [isRadioListening, setIsRadioListening] = useState(false);
  const [currentTrack, setCurrentTrack] = useState<Track | null>(null);

  // spore:radio: links opened from outside (Radica's "Tune In on Spore", a browser): the launch URL, then later ones.
  useEffect(() => {
    const open = (urls: string[] | null) => {
      const link = urls?.find((u) => /^spore:/i.test(u));
      if (!link) return;
      setLobbyListenLink(link);
      setActiveTab('radio');
      setRadioSubTab('listen');
    };
    getCurrent().then(open).catch(() => {});
    const unlisten = onOpenUrl(open).catch(() => undefined);
    return () => void unlisten.then((stop) => stop?.());
  }, []);
  const [isPlaying, setIsPlaying] = useState(false);
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const [shares, setShares] = useState<Track[]>([]);
  const [libraryLoaded, setLibraryLoaded] = useState(false);
  const [networkPeers, setNetworkPeers] = useState<PeerInfo[]>([]);
  const [networkResults, setNetworkResults] = useState<SearchResult[]>([]);
  const [isSyncingNetwork, setIsSyncingNetwork] = useState(false);
  const [lastQuery, setLastQuery] = useState('');
  const [searchFormat, setSearchFormat] = useState('ALL');
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [browsingUser, setBrowsingUser] = useState<string | null>(null);
  const [broadcastStream, setBroadcastStream] = useState<MediaStream | null>(null);
  const [broadcastMixer, setBroadcastMixer] = useState<RadioBroadcastMixer | null>(null);
  const [localDuckFactor, setLocalDuckFactor] = useState(1);
  const [isRadioLive, setIsRadioLive] = useState(false);
  const [radioQueue, setRadioQueue] = useState<Track[]>([]);
  const [radioQueueIndex, setRadioQueueIndex] = useState(0);
  const [radioSourceMode, setRadioSourceMode] = useState<'playlist' | 'mic' | 'system' | 'url'>('playlist');

  const [myPeerId] = useState(() => getOrCreatePeerId());
  const unreadChat = useChatAlerts(myPeerId, activeTab === 'chat');
  const [username, setUsername] = useState(() => getStoredUsername());
  const [downloadDir, setDownloadDir] = useState(() => {
    try {
      return localStorage.getItem('spore_download_dir') || 'D:\\Music\\SporeDownloads';
    } catch {
      return 'D:\\Music\\SporeDownloads';
    }
  });
  const [freenetWsUrl] = useState(() => getStoredFreenetUrl());

  const sharesRef = useRef<Track[]>(shares);
  sharesRef.current = shares;
  const p2pNodeRef = useRef<FreenetP2pNode | null>(null);

  useEffect(() => {
    try {
      if (!localStorage.getItem('spore_download_dir')) {
        void invoke<string>('get_default_download_dir')
          .then((dir) => setDownloadDir(dir))
          .catch(() => {});
      }
    } catch {}
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem('spore_download_dir', downloadDir);
    } catch {}
  }, [downloadDir]);

  // Scanning a folder is slow (ID3/FLAC parsing + BLAKE3 hashing over a whole library): keep the result past a
  // restart instead of asking for it again every time the app opens.
  useEffect(() => {
    invoke<Track[] | null>('load_library')
      .then((saved) => {
        const legacy = saved ? null : localStorage.getItem(LEGACY_SHARES_KEY);
        if (saved) setShares(saved);
        else if (legacy) setShares(JSON.parse(legacy) as Track[]);
        setLibraryLoaded(true);
      })
      // Leave libraryLoaded false: saving now would overwrite the unreadable library with an empty one.
      .catch((err) => console.error('Failed to load library, not saving changes this session:', err));
  }, []);

  useEffect(() => {
    if (!libraryLoaded) return;
    invoke('save_library', { tracks: shares })
      .then(() => localStorage.removeItem(LEGACY_SHARES_KEY))
      .catch((err) => console.error('Failed to save library:', err));
  }, [shares, libraryLoaded]);

  // The radio plays only audio: shares also hold release extras (artwork, cue sheets, notes).
  const radioShares = shares.filter(isAudioTrack);

  useEffect(() => {
    if (radioQueue.length === 0 && radioShares.length > 0) {
      setRadioQueue(radioShares);
      setRadioQueueIndex(0);
    }
  }, [shares, radioQueue.length]);

  const handlePlayTrack = (track: Track) => {
    setCurrentTrack(track);
    setIsPlaying(true);
    if (isRadioLive && radioSourceMode === 'playlist') {
      const idx = radioQueue.findIndex((t) => t.path === track.path);
      if (idx >= 0) {
        setRadioQueueIndex(idx);
      }
    }
  };

  const handleNextTrack = () => {
    if (isRadioLive && radioSourceMode === 'playlist' && radioQueue.length > 0) {
      const nextIdx = (radioQueueIndex + 1) % radioQueue.length;
      setRadioQueueIndex(nextIdx);
      setCurrentTrack(radioQueue[nextIdx]);
      setIsPlaying(true);
      return;
    }

    if (!currentTrack || shares.length === 0) {
      setIsPlaying(false);
      return;
    }
    const idx = shares.findIndex((t) => t.path === currentTrack.path);
    if (idx >= 0 && idx < shares.length - 1) {
      setCurrentTrack(shares[idx + 1]);
      setIsPlaying(true);
    } else {
      setIsPlaying(false);
    }
  };

  const handlePrevTrack = () => {
    if (isRadioLive && radioSourceMode === 'playlist' && radioQueue.length > 0) {
      const prevIdx = (radioQueueIndex - 1 + radioQueue.length) % radioQueue.length;
      setRadioQueueIndex(prevIdx);
      setCurrentTrack(radioQueue[prevIdx]);
      setIsPlaying(true);
      return;
    }

    if (!currentTrack || shares.length === 0) return;
    const idx = shares.findIndex((t) => t.path === currentTrack.path);
    if (idx > 0) {
      setCurrentTrack(shares[idx - 1]);
      setIsPlaying(true);
    }
  };

  // Start P2P Seeder/Downloader node on Freenet
  useEffect(() => {
    const node = new FreenetP2pNode();
    p2pNodeRef.current = node;

    void node
      .start(myPeerId, freenetWsUrl, () => sharesRef.current, {
        onUploadStart: (transferId, peerUser, peerId, track) => {
          setTransfers((prev) => [
            {
              id: transferId,
              type: 'upload',
              status: 'transferring',
              progressPercent: 0,
              speedBps: 0,
              transferredBytes: 0,
              etaSecs: 0,
              peerUser,
              peerId,
              track,
            },
            ...prev.filter((t) => t.id !== transferId),
          ]);
        },
        onUploadProgress: (transferId, transferredBytes, speedBps, etaSecs) => {
          setTransfers((prev) =>
            prev.map((item) => {
              if (item.id !== transferId) return item;
              const pct = item.track.size_bytes > 0 ? Math.min(100, (transferredBytes / item.track.size_bytes) * 100) : 0;
              return { ...item, transferredBytes, progressPercent: pct, speedBps, etaSecs, status: 'transferring' };
            })
          );
        },
        onUploadComplete: (transferId) => {
          setTransfers((prev) =>
            prev.map((item) =>
              item.id === transferId
                ? { ...item, transferredBytes: item.track.size_bytes, progressPercent: 100, status: 'completed', etaSecs: 0 }
                : item
            )
          );
        },
        onUploadError: (transferId, error) => {
          setTransfers((prev) =>
            prev.map((item) => (item.id === transferId ? { ...item, status: 'failed', error } : item))
          );
        },
      })
      .catch((err) => {
        console.warn('[Spore P2P] Seeder standby (Freenet node offline?):', err);
      });

    return () => {
      node.stop();
      if (p2pNodeRef.current === node) p2pNodeRef.current = null;
    };
  }, [myPeerId, freenetWsUrl]);

  const handlePublishCatalog = async (): Promise<number> => {
    const { publishedTracks } = await publishCatalogToFreenet(myPeerId, username, shares, freenetWsUrl);
    return publishedTracks;
  };

  const applySearchFilter = (query: string, netRes: SearchResult[]) => {
    const q = query.trim().toLowerCase();
    const localMatching: SearchResult[] = shares
      .filter(
        (t) =>
          !q ||
          t.title.toLowerCase().includes(q) ||
          t.artist.toLowerCase().includes(q) ||
          t.album.toLowerCase().includes(q) ||
          t.genre.toLowerCase().includes(q) ||
          relPath(t).toLowerCase().includes(q)
      )
      .map((t, i) => ({
        id: `res-local-${i}-${t.blake3_hash.slice(0, 8)}`,
        track: t,
        peerUser: username,
        freeSlots: 4,
        queueLength: 0,
        speedKbps: 8500,
      }));

    const remoteMatching = netRes.filter(
      (r) =>
        !q ||
        r.track.title.toLowerCase().includes(q) ||
        r.track.artist.toLowerCase().includes(q) ||
        r.track.album.toLowerCase().includes(q) ||
        r.track.genre.toLowerCase().includes(q) ||
        relPath(r.track).toLowerCase().includes(q) ||
        r.peerUser.toLowerCase().includes(q)
    );

    // Show remote Freenet peer results first, then local shares
    setSearchResults([...remoteMatching, ...localMatching]);
  };

  const handleSyncNetwork = async () => {
    setIsSyncingNetwork(true);
    try {
      const { peers, results } = await fetchNetworkCatalogs(myPeerId, freenetWsUrl);
      setNetworkPeers(peers);
      setNetworkResults(results);
      applySearchFilter(lastQuery, results);
    } catch (err) {
      console.warn('[Spore P2P] Sync failed:', err);
    } finally {
      setIsSyncingNetwork(false);
    }
  };

  // Search across Freenet peer catalogs and local shares
  const handleSearch = (query: string) => {
    setLastQuery(query);
    if (!query.trim() && networkResults.length === 0) {
      setSearchResults([]);
      return;
    }
    applySearchFilter(query, networkResults);
  };

  const handleDownloadTrack = (res: SearchResult) => {
    const transferId = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    if (!res.peerId) {
      setTransfers((prev) => [
        {
          id: transferId,
          type: 'download',
          status: 'failed',
          progressPercent: 0,
          speedBps: 0,
          transferredBytes: 0,
          etaSecs: 0,
          peerUser: res.peerUser,
          track: res.track,
          error: 'Local track (already on this machine) or missing peer ID.',
        },
        ...prev,
      ]);
      return;
    }

    const newItem: TransferItem = {
      id: transferId,
      type: 'download',
      status: 'transferring',
      progressPercent: 0,
      speedBps: 0,
      transferredBytes: 0,
      etaSecs: 0,
      peerUser: res.peerUser,
      peerId: res.peerId,
      track: res.track,
    };
    setTransfers((prev) => [newItem, ...prev]);
    runDownload(newItem, 0);
  };

  const runDownload = (target: TransferItem, resumeFrom: number) => {
    const transferId = target.id;
    const update = (fn: (item: TransferItem) => TransferItem) =>
      setTransfers((prev) => prev.map((item) => (item.id === transferId ? fn(item) : item)));

    void p2pNodeRef.current?.startDownload(transferId, target.peerId!, target.track, downloadDir, {
      onProgress: (transferredBytes, speedBps, etaSecs) => {
        update((item) => {
          const pct = item.track.size_bytes > 0 ? Math.min(100, (transferredBytes / item.track.size_bytes) * 100) : 0;
          return { ...item, transferredBytes, progressPercent: pct, speedBps, etaSecs, status: 'transferring', error: undefined };
        });
      },
      onRetry: (attempt, maxRetries, delayMs, error) => {
        update((item) => ({
          ...item,
          status: 'queued',
          speedBps: 0,
          error: `Retry ${attempt}/${maxRetries} in ${Math.round(delayMs / 1000)}s: ${error}`,
        }));
      },
      onComplete: (localPath) => {
        setTransfers((prev) =>
          prev.map((item) =>
            item.id === transferId
              ? {
                  ...item,
                  transferredBytes: item.track.size_bytes,
                  progressPercent: 100,
                  status: 'completed',
                  etaSecs: 0,
                  localPath,
                }
              : item
          )
        );
      },
      onError: (error) => {
        update((item) => ({ ...item, status: 'failed', speedBps: 0, error }));
      },
    }, resumeFrom);
  };

  // Manual retry once automatic retries are used up; resumes from what is already on disk.
  const handleRetryTransfer = (id: string) => {
    const target = transfers.find((t) => t.id === id);
    if (!target || target.type !== 'download' || !target.peerId) return;
    setTransfers((prev) =>
      prev.map((t) => (t.id === id ? { ...t, status: 'queued', error: undefined } : t))
    );
    runDownload(target, target.transferredBytes);
  };

  const handleTogglePause = (id: string) => {
    setTransfers((prev) =>
      prev.map((t) => (t.id === id ? { ...t, status: t.status === 'paused' ? 'transferring' : 'paused' } : t))
    );
  };

  const handleCancelTransfer = (id: string) => {
    const target = transfers.find((t) => t.id === id);
    if (target && target.type === 'download') {
      p2pNodeRef.current?.cancelDownload(id, target.peerId, downloadDir, relPath(target.track));
    }
    setTransfers((prev) => prev.filter((t) => t.id !== id));
  };

  const handleClearCompleted = () => {
    setTransfers((prev) => prev.filter((t) => t.status !== 'completed' && t.status !== 'failed'));
  };

  return (
    <div className="flex flex-col h-screen w-screen bg-neutral-950 text-neutral-100 select-none overflow-hidden font-sans">
      {/* Top Header / Navigation Tabs */}
      <header className="h-13 bg-neutral-900 border-b border-neutral-800 px-4 flex items-center justify-between z-20">
        {/* Brand */}
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <img src="/spore.svg" alt="" className="w-6 h-6" />
            <span className="font-extrabold text-base tracking-tight text-neutral-100 font-mono">SPORE</span>
          </div>
          <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-emerald-950 text-emerald-400 border border-emerald-800/80 font-semibold">
            Freenet P2P
          </span>
        </div>

        {/* 3 Core Navigation Tabs */}
        <nav className="flex items-center gap-1.5 font-mono text-xs">
          <button
            onClick={() => setActiveTab('search')}
            className={`px-3.5 py-1.5 rounded flex items-center gap-2 transition-colors cursor-pointer ${
              activeTab === 'search'
                ? 'bg-neutral-800 text-emerald-400 border border-neutral-700 font-semibold'
                : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/60'
            }`}
          >
            <Search className="w-3.5 h-3.5" />
            Search
          </button>

          <button
            onClick={() => setActiveTab('transfers')}
            className={`px-3.5 py-1.5 rounded flex items-center gap-2 transition-colors cursor-pointer ${
              activeTab === 'transfers'
                ? 'bg-neutral-800 text-emerald-400 border border-neutral-700 font-semibold'
                : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/60'
            }`}
          >
            <ArrowDownUp className="w-3.5 h-3.5" />
            Transfers
            {transfers.filter((t) => t.status === 'transferring').length > 0 && (
              <span className="px-1.5 py-0.2 rounded-full bg-emerald-500 text-neutral-950 text-[10px] font-bold">
                {transfers.filter((t) => t.status === 'transferring').length}
              </span>
            )}
          </button>

          <button
            onClick={() => setActiveTab('shares')}
            className={`px-3.5 py-1.5 rounded flex items-center gap-2 transition-colors cursor-pointer ${
              activeTab === 'shares'
                ? 'bg-neutral-800 text-emerald-400 border border-neutral-700 font-semibold'
                : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/60'
            }`}
          >
            <HardDrive className="w-3.5 h-3.5" />
            Shares
            {shares.length > 0 && (
              <span className="text-[10px] text-neutral-400">({shares.length})</span>
            )}
          </button>

          <button
            onClick={() => setActiveTab('radio')}
            className={`px-3.5 py-1.5 rounded flex items-center gap-2 transition-colors cursor-pointer ${
              activeTab === 'radio'
                ? 'bg-neutral-800 text-rose-400 border border-neutral-700 font-semibold shadow-inner'
                : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/60'
            }`}
          >
            <Radio className={`w-3.5 h-3.5 ${isRadioLive ? 'text-rose-400 animate-pulse' : ''}`} />
            Radio FM
            {isRadioLive && (
              <span className="px-1.5 py-0.2 rounded-full bg-rose-500/20 text-rose-400 border border-rose-500/50 text-[9px] font-bold">
                LIVE
              </span>
            )}
            {isRadioListening && <Headphones className="w-3.5 h-3.5 text-cyan-400" aria-label="Listening" />}
          </button>

          <button
            onClick={() => setActiveTab('chat')}
            className={`px-3.5 py-1.5 rounded flex items-center gap-2 transition-colors cursor-pointer ${
              activeTab === 'chat'
                ? 'bg-neutral-800 text-emerald-400 border border-neutral-700 font-semibold'
                : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/60'
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5" />
            Chat
            {unreadChat > 0 && (
              <span className="px-1.5 py-0.2 rounded-full bg-emerald-500 text-neutral-950 text-[10px] font-bold">
                {unreadChat > 99 ? '99+' : unreadChat}
                <span className="sr-only"> unread messages</span>
              </span>
            )}
          </button>

          <button
            onClick={() => setActiveTab('settings')}
            title="Settings"
            aria-label="Settings"
            className={`p-1.5 rounded flex items-center transition-colors cursor-pointer ${
              activeTab === 'settings'
                ? 'bg-neutral-800 text-emerald-400 border border-neutral-700 shadow-inner'
                : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/60'
            }`}
          >
            <Settings className="w-4 h-4" />
          </button>
        </nav>

        {/* Freenet Status & Identity */}
        <div className="flex items-center gap-4 text-xs font-mono">
          <NetworkStatus />
          <div className="flex items-center gap-1 text-[11px] text-neutral-400 bg-neutral-950 px-2 py-1 rounded border border-neutral-800">
            <Shield className="w-3 h-3 text-cyan-400 shrink-0" />
            <span>@</span>
            <input
              type="text"
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                setStoredUsername(e.target.value);
              }}
              className="bg-transparent text-neutral-200 w-24 focus:outline-none"
              title={`Peer ID: ${myPeerId}`}
            />
          </div>
        </div>
      </header>

      <FreenetOfflineBanner />

      {/* Main Tab Viewport */}
      <main className="flex-1 overflow-y-auto relative flex flex-col">
        {activeTab === 'settings' && <SettingsView />}

        {activeTab === 'chat' && (
          <ChatView
            myPeerId={myPeerId}
            onListen={(link) => {
              setLobbyListenLink(link);
              setActiveTab('radio');
              setRadioSubTab('listen');
            }}
          />
        )}

        {activeTab === 'search' && (
          <SearchView
            results={searchResults.map((res) => {
              // Network results have no path; play our own copy (shared or downloaded) if we have one.
              if (res.track.path) return res;
              const hash = res.track.blake3_hash;
              const path =
                hash &&
                (shares.find((t) => t.blake3_hash === hash)?.path ||
                  transfers.find((t) => t.type === 'download' && t.status === 'completed' && t.track.blake3_hash === hash)?.localPath);
              return path ? { ...res, track: { ...res.track, path } } : res;
            })}
            query={lastQuery}
            onSearch={handleSearch}
            filterFormat={searchFormat}
            onFilterFormatChange={setSearchFormat}
            onSyncNetwork={handleSyncNetwork}
            isSyncingNetwork={isSyncingNetwork}
            networkPeersCount={networkPeers.filter((p) => p.peer_id !== myPeerId).length}
            onlineUsers={networkPeers.filter((p) => p.peer_id !== myPeerId).map((p) => p.username)}
            networkTracksCount={networkResults.length}
            onPlayTrack={handlePlayTrack}
            onDownloadTrack={handleDownloadTrack}
            onBrowseUser={(u) => setBrowsingUser(u)}
          />
        )}

        {activeTab === 'transfers' && (
          <TransfersView
            transfers={transfers}
            downloadDir={downloadDir}
            onChangeDownloadDir={setDownloadDir}
            onTogglePause={handleTogglePause}
            onCancelTransfer={handleCancelTransfer}
            onRetryTransfer={handleRetryTransfer}
            onClearCompleted={handleClearCompleted}
            onPlayTrack={handlePlayTrack}
          />
        )}

        {activeTab === 'shares' && (
          <MySharesView
            shares={shares}
            onSetShares={(newShares) => {
              setShares(newShares);
              if (!currentTrack && newShares.length > 0) {
                setCurrentTrack(newShares[0]);
              }
            }}
            onPlayTrack={handlePlayTrack}
            onPublishCatalog={handlePublishCatalog}
          />
        )}

        {/* Keep both radio views always mounted so switching tabs never interrupts a broadcast or listening */}
        <div className={activeTab === 'radio' ? 'flex-1 flex flex-col overflow-hidden' : 'hidden'}>
          <div className="shrink-0 px-4 bg-neutral-900 border-b border-neutral-800">
            <div role="tablist" aria-label="Radio" className="max-w-6xl mx-auto flex gap-1 font-mono text-xs">
              {(
                [
                  { id: 'broadcast', label: 'Broadcast', icon: Radio, active: isRadioLive, accent: 'rose' },
                  { id: 'listen', label: 'Listen', icon: Headphones, active: isRadioListening, accent: 'cyan' },
                ] as const
              ).map(({ id, label, icon: Icon, active, accent }) => {
                const selected = radioSubTab === id;
                return (
                  <button
                    key={id}
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setRadioSubTab(id)}
                    className={`px-3 py-2 -mb-px border-b-2 flex items-center gap-2 transition-colors cursor-pointer ${
                      selected
                        ? accent === 'rose'
                          ? 'border-rose-500 text-rose-400 font-semibold'
                          : 'border-cyan-500 text-cyan-400 font-semibold'
                        : 'border-transparent text-neutral-400 hover:text-neutral-200'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    {label}
                    {active && (
                      <span
                        className={`w-1.5 h-1.5 rounded-full animate-pulse ${accent === 'rose' ? 'bg-rose-500' : 'bg-cyan-400'}`}
                        aria-label={id === 'broadcast' ? 'on air' : 'listening'}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
          <div role="tabpanel" className={radioSubTab === 'listen' ? 'flex-1 flex flex-col overflow-hidden' : 'hidden'}>
            <ListenView listenLink={lobbyListenLink} onListeningChange={setIsRadioListening} />
          </div>
          <div role="tabpanel" className={radioSubTab === 'broadcast' ? 'flex-1 flex flex-col overflow-hidden' : 'hidden'}>
            <RadioView
              username={username}
              shares={radioShares}
              onPlayTrack={handlePlayTrack}
              currentPlayingTrack={currentTrack}
              isPlaying={isPlaying}
              broadcastStream={broadcastStream}
              broadcastMixer={broadcastMixer}
              onLocalDuckFactorChange={setLocalDuckFactor}
              isVisible={activeTab === 'radio' && radioSubTab === 'broadcast'}
              onBroadcastingChange={setIsRadioLive}
              broadcastQueue={radioQueue}
              queueIndex={radioQueueIndex}
              onSetBroadcastQueue={setRadioQueue}
              onSetQueueIndex={setRadioQueueIndex}
              sourceMode={radioSourceMode}
              onSourceModeChange={setRadioSourceMode}
            />
          </div>
        </div>
      </main>

      {/* Docked Audio Player Bar */}
      <AudioPlayerBar
        currentTrack={currentTrack}
        isPlaying={isPlaying}
        onTogglePlay={() => setIsPlaying(!isPlaying)}
        onNext={handleNextTrack}
        onPrev={handlePrevTrack}
        onBroadcastStreamReady={setBroadcastStream}
        onBroadcastMixerReady={setBroadcastMixer}
        localDuckFactor={localDuckFactor}
      />

      {/* Browse User Shares Modal */}
      <BrowseSharesModal
        username={browsingUser}
        tracks={
          browsingUser && browsingUser !== username
            ? networkResults.filter((r) => r.peerUser === browsingUser).map((r) => r.track)
            : shares
        }
        onClose={() => setBrowsingUser(null)}
        onDownloadTrack={(track, user) => {
          const peerMatch = networkResults.find((r) => r.peerUser === user);
          handleDownloadTrack({
            id: `dl-${Date.now()}`,
            peerUser: user,
            peerId: peerMatch?.peerId,
            freeSlots: 2,
            queueLength: 0,
            speedKbps: 4000,
            track,
          });
          setActiveTab('transfers');
          setBrowsingUser(null);
        }}
        onDownloadAll={(tracks, user) => {
          const peerMatch = networkResults.find((r) => r.peerUser === user);
          tracks.forEach((track) => {
            handleDownloadTrack({
              id: `dl-${Date.now()}-${Math.random()}`,
              peerUser: user,
              peerId: peerMatch?.peerId,
              freeSlots: 2,
              queueLength: 0,
              speedKbps: 4000,
              track,
            });
          });
          setActiveTab('transfers');
          setBrowsingUser(null);
        }}
      />
    </div>
  );
}

export default App;
