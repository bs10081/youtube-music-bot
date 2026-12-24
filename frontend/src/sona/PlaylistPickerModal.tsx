import { useState, type FormEvent } from "react";
import { ListMusic, Plus } from "lucide-react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { useLibraryStore } from "@/stores/libraryStore";
import { useToast } from "@/components/ui/toast";

export function PlaylistPickerModal() {
  const track = useLibraryStore((s) => s.playlistPickerTrack);
  const playlists = useLibraryStore((s) => s.snapshot?.playlists);
  const close = useLibraryStore((s) => s.closePlaylistPicker);
  const { showToast } = useToast();
  const [newName, setNewName] = useState("");

  if (!track) return null;
  const playlistList = playlists ?? [];

  const addTo = async (playlistId: string, playlistName: string) => {
    await useLibraryStore.getState().addTrackToPlaylist(playlistId, track);
    showToast({ message: `已加入「${playlistName}」`, type: "success" });
    close();
  };

  const createAndAdd = async (e: FormEvent) => {
    e.preventDefault();
    const name = newName.trim();
    if (!name) return;
    const created = await useLibraryStore.getState().createPlaylist(name);
    await useLibraryStore.getState().addTrackToPlaylist(created.id, track);
    setNewName("");
    showToast({ message: `已建立「${created.name}」並加入歌曲`, type: "success" });
    close();
  };

  return (
    <Dialog open={Boolean(track)} onOpenChange={(o) => !o && close()}>
      <DialogContent>
        <div className="res-dialog-header">
          <DialogTitle>加入個人歌單</DialogTitle>
          <DialogDescription>
            {track.title} — {track.artist}
          </DialogDescription>
          <DialogClose />
        </div>
        <div className="res-dialog-body flex flex-col gap-4">
          <form onSubmit={(e) => void createAndAdd(e)} className="flex gap-2">
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="輸入新歌單名稱並直接加入…"
              className="sona-input flex-1"
            />
            <button
              type="submit"
              disabled={!newName.trim()}
              className="sona-btn-solid"
            >
              <Plus size={14} />
              <span>建立並加入</span>
            </button>
          </form>

          {playlistList.length > 0 && (
            <div className="sona-ledger">
              {playlistList.map((pl, idx) => (
                <button
                  key={pl.id}
                  type="button"
                  onClick={() => void addTo(pl.id, pl.name)}
                  className="sona-row w-full border-x-0 border-t-0 bg-transparent text-left"
                >
                  <span className="sona-row-idx">
                    {String(idx + 1).padStart(2, "0")}
                  </span>
                  <div className="sona-row-thumb">
                    <ListMusic size={15} className="text-[var(--ink-3)]" />
                  </div>
                  <div className="sona-row-main">
                    <div className="sona-row-title">
                      <span className="text">{pl.name}</span>
                    </div>
                    <div className="sona-row-sub">{pl.tracks.length} 首歌曲</div>
                  </div>
                  <Plus size={15} className="text-[var(--ink-2)]" />
                </button>
              ))}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
