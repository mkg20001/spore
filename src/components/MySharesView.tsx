import { useState, useRef, FC } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Folder, FolderCheck, RefreshCw, HardDrive, Music, Disc, Hash, Globe2, Play, Pencil } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { Track } from '../types';
import { EditTagsModal } from './EditTagsModal';

interface MySharesViewProps {
  shares: Track[];
  onSetShares: (tracks: Track[]) => void;
  onPlayTrack: (track: Track) => void;
  onPublishCatalog: () => Promise<number>;
}

export const MySharesView: FC<MySharesViewProps> = ({
  shares,
  onSetShares,
  onPlayTrack,
  onPublishCatalog,
}) => {
  const [folderPath, setFolderPath] = useState('D:\\Music');
  const [isScanning, setIsScanning] = useState(false);
  const [isPublishing, setIsPublishing] = useState(false);
  const [scanMessage, setScanMessage] = useState('');
  const [publishedToFreenet, setPublishedToFreenet] = useState(false);
  const [editingTrack, setEditingTrack] = useState<Track | null>(null);

  const handleScan = async () => {
    if (!folderPath) return;
    setIsScanning(true);
    setScanMessage('Scanning directory and extracting ID3/FLAC metadata via Rust...');
    try {
      const results = await invoke<Track[]>('scan_music_folder', {
        folderPath,
      });
      onSetShares(results);
      setScanMessage(`Scan finished: ${results.length} audio tracks indexed with BLAKE3 hashes.`);
    } catch (err: unknown) {
      console.error(err);
      setScanMessage(`Scan error: ${String(err)}`);
    } finally {
      setIsScanning(false);
    }
  };

  const handleTrackUpdated = (updatedTrack: Track) => {
    const updatedList = shares.map((t) => (t.path === updatedTrack.path ? updatedTrack : t));
    onSetShares(updatedList);
    setScanMessage(`Updated metadata & rehashed: ${updatedTrack.artist} — ${updatedTrack.title}`);
  };

  // Only render visible rows: a full library is thousands of rows and froze the UI after a scan.
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: shares.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 30,
    overscan: 20,
  });
  const virtualRows = virtualizer.getVirtualItems();
  const padTop = virtualRows[0]?.start ?? 0;
  const padBottom = virtualRows.length ? virtualizer.getTotalSize() - virtualRows[virtualRows.length - 1].end : 0;

  const totalBytes = shares.reduce((acc, t) => acc + t.size_bytes, 0);
  const totalGB = (totalBytes / (1024 * 1024 * 1024)).toFixed(2);
  const uniqueArtists = new Set(shares.map((t) => t.artist)).size;
  const uniqueAlbums = new Set(shares.map((t) => t.album)).size;

  const handlePublishFreenet = async () => {
    setIsPublishing(true);
    setScanMessage('Publishing catalog to Freenet P2P directory...');
    try {
      const count = await onPublishCatalog();
      setPublishedToFreenet(true);
      setScanMessage(`Catalog published on Freenet (${count} tracks). Peers can now search & download your music.`);
    } catch (err: unknown) {
      setPublishedToFreenet(false);
      setScanMessage(`Freenet publish error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsPublishing(false);
    }
  };

  return (
    <div className="flex-1 flex flex-col h-full bg-neutral-950 overflow-hidden font-mono">
      {/* Folder Picker & Actions Bar */}
      <div className="p-4 bg-neutral-900/70 border-b border-neutral-800 flex flex-col md:flex-row items-center justify-between gap-4 text-xs">
        <div className="flex items-center gap-3 w-full md:w-auto flex-1 max-w-2xl">
          <Folder className="w-5 h-5 text-emerald-400 shrink-0" />
          <div className="flex-1 flex gap-2">
            <input
              type="text"
              value={folderPath}
              onChange={(e) => setFolderPath(e.target.value)}
              placeholder="Local music directory path (e.g. D:\Music or C:\Users\name\Music)"
              className="flex-1 bg-neutral-950 border border-neutral-800 rounded px-3 py-1.5 text-xs text-neutral-100 placeholder:text-neutral-600 focus:outline-none focus:border-emerald-500/80 font-sans"
            />
            <button
              onClick={handleScan}
              disabled={isScanning}
              className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-neutral-950 font-bold rounded flex items-center gap-2 transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isScanning ? 'animate-spin' : ''}`} />
              {isScanning ? 'Scanning...' : 'Scan Directory'}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <button
            onClick={() => void handlePublishFreenet()}
            disabled={shares.length === 0 || isPublishing}
            className={`px-3 py-1.5 rounded flex items-center gap-2 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
              publishedToFreenet
                ? 'bg-neutral-800 text-emerald-400 border border-emerald-500/40'
                : 'bg-emerald-950 text-emerald-400 border border-emerald-800/80 hover:bg-emerald-900/60'
            }`}
          >
            <Globe2 className={`w-3.5 h-3.5 ${isPublishing ? 'animate-spin' : ''}`} />
            {isPublishing ? 'Publishing...' : publishedToFreenet ? 'Catalog Published on Freenet' : 'Publish Catalog on Freenet'}
          </button>
        </div>
      </div>

      {scanMessage && (
        <div className="px-4 py-1.5 bg-emerald-950/40 border-b border-emerald-900/50 text-[11px] text-emerald-400 flex items-center justify-between">
          <span>{scanMessage}</span>
          <button onClick={() => setScanMessage('')} className="text-emerald-600 hover:text-emerald-300">✕</button>
        </div>
      )}

      {/* Metrics Cards */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3 p-4 bg-neutral-900/20 border-b border-neutral-900">
        <div className="bg-neutral-900/60 border border-neutral-800/80 p-3 rounded-md">
          <div className="flex items-center gap-2 text-neutral-400 text-[11px]">
            <Music className="w-3.5 h-3.5 text-emerald-400" />
            Indexed Tracks
          </div>
          <div className="text-xl font-bold text-neutral-100 mt-1">{shares.length}</div>
        </div>
        <div className="bg-neutral-900/60 border border-neutral-800/80 p-3 rounded-md">
          <div className="flex items-center gap-2 text-neutral-400 text-[11px]">
            <Disc className="w-3.5 h-3.5 text-cyan-400" />
            Unique Artists
          </div>
          <div className="text-xl font-bold text-neutral-100 mt-1">{uniqueArtists}</div>
        </div>
        <div className="bg-neutral-900/60 border border-neutral-800/80 p-3 rounded-md">
          <div className="flex items-center gap-2 text-neutral-400 text-[11px]">
            <FolderCheck className="w-3.5 h-3.5 text-amber-400" />
            Albums
          </div>
          <div className="text-xl font-bold text-neutral-100 mt-1">{uniqueAlbums}</div>
        </div>
        <div className="bg-neutral-900/60 border border-neutral-800/80 p-3 rounded-md">
          <div className="flex items-center gap-2 text-neutral-400 text-[11px]">
            <HardDrive className="w-3.5 h-3.5 text-purple-400" />
            Shared Storage
          </div>
          <div className="text-xl font-bold text-neutral-100 mt-1">{totalGB} GB</div>
        </div>
        <div className="bg-neutral-900/60 border border-neutral-800/80 p-3 rounded-md">
          <div className="flex items-center gap-2 text-neutral-400 text-[11px]">
            <Hash className="w-3.5 h-3.5 text-emerald-400" />
            BLAKE3 Hashing
          </div>
          <div className="text-xs font-bold text-emerald-400 mt-2">Active (Wire-speed)</div>
        </div>
      </div>

      {/* Local Tracklist Table */}
      <div ref={scrollRef} className="flex-1 overflow-auto">
        <table className="w-full text-left border-collapse text-xs select-none">
          <thead className="bg-neutral-900 sticky top-0 border-b border-neutral-800 text-[11px] text-neutral-400 uppercase tracking-wider z-10">
            <tr>
              <th className="py-2 px-3 w-8"></th>
              <th className="py-2 px-3">Title</th>
              <th className="py-2 px-3">Artist</th>
              <th className="py-2 px-3">Album</th>
              <th className="py-2 px-2 text-center w-16">Format</th>
              <th className="py-2 px-2 text-right w-20">Bitrate</th>
              <th className="py-2 px-2 text-right w-24">Size</th>
              <th className="py-2 px-3 w-36">BLAKE3 Hash</th>
              <th className="py-2 px-3 text-center w-16">Edit</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-900 font-mono">
            {shares.length === 0 ? (
              <tr>
                <td colSpan={9} className="py-12 text-center text-neutral-500 font-sans text-xs">
                  No files scanned yet. Enter your local music folder path above and click <b>Scan Directory</b>!
                </td>
              </tr>
            ) : (
              <>
              {padTop > 0 && <tr style={{ height: padTop }} />}
              {virtualRows.map(({ index: i }) => {
                const track = shares[i];
                const isAudio = ['MP3', 'FLAC', 'WAV', 'OGG', 'OPUS', 'M4A', 'AAC', 'AIFF'].includes(track.format.toUpperCase());
                return (
                  <tr key={i} data-index={i} ref={virtualizer.measureElement} className="hover:bg-neutral-900/40 group">
                    <td className="py-1.5 px-3 text-center">
                      {isAudio ? (
                        <button
                          onClick={() => onPlayTrack(track)}
                          className="text-neutral-500 hover:text-emerald-400 transition-colors cursor-pointer"
                          title="Play track locally"
                        >
                          <Play className="w-3.5 h-3.5 fill-current" />
                        </button>
                      ) : (
                        <span className="text-neutral-600 text-[10px]">•</span>
                      )}
                    </td>
                    <td className="py-1.5 px-3 font-sans text-neutral-200 truncate max-w-xs">{track.title}</td>
                    <td className="py-1.5 px-3 font-sans text-neutral-400 truncate">{track.artist}</td>
                    <td className="py-1.5 px-3 text-neutral-400 truncate">{track.album}</td>
                    <td className="py-1.5 px-2 text-center">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                          track.format === 'FLAC'
                            ? 'bg-amber-950/80 text-amber-400 border border-amber-800/60'
                            : track.format === 'MP3'
                            ? 'bg-emerald-950/80 text-emerald-400 border border-emerald-800/60'
                            : isAudio
                            ? 'bg-cyan-950/80 text-cyan-400 border border-cyan-800/60'
                            : 'bg-purple-950/80 text-purple-300 border border-purple-800/60'
                        }`}
                      >
                        {track.format}
                      </span>
                    </td>
                    <td className="py-1.5 px-2 text-right text-neutral-400">
                      {track.bitrate_kbps ? `${track.bitrate_kbps}k` : '--'}
                    </td>
                    <td className="py-1.5 px-2 text-right text-neutral-300">
                      {(track.size_bytes / (1024 * 1024)).toFixed(1)} MB
                    </td>
                    <td className="py-1.5 px-3 text-neutral-500 text-[10px] truncate max-w-[130px]" title={track.blake3_hash}>
                      {track.blake3_hash ? `${track.blake3_hash.slice(0, 10)}...` : '--'}
                    </td>
                    <td className="py-1.5 px-3 text-center">
                      {isAudio ? (
                        <button
                          onClick={() => setEditingTrack(track)}
                          className="p-1 rounded bg-neutral-800 hover:bg-emerald-600 hover:text-neutral-950 text-neutral-400 hover:text-neutral-950 transition-colors cursor-pointer"
                          title="Edit ID3 / Vorbis tags on disk"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                      ) : (
                        <span className="text-neutral-600 text-[10px]" title="Extra (read-only)">--</span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {padBottom > 0 && <tr style={{ height: padBottom }} />}
              </>
            )}
          </tbody>
        </table>
      </div>

      {/* Edit Tags Modal */}
      <EditTagsModal
        track={editingTrack}
        onClose={() => setEditingTrack(null)}
        onTrackUpdated={handleTrackUpdated}
      />
    </div>
  );
};
