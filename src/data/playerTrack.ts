import type { MoodId } from "./moods"
import { happyTracks } from "./happyPlaylist"
import { melancholicTracks } from "./melancholicPlaylist"
import { chillTracks } from "./chillPlaylist"

/** Track data for the Player. Track IDs are unique within a mood playlist. */
export type PlayerTrack = {
  id: string
  title: string
  artist: string
  durationLabel: string
  /** Optional elapsed label. The Player derives its display from native playback time. */
  elapsedLabel?: string
  artwork: string
  /** Optional CSS `object-position` focal points for `artwork` inside the
   *  Player's landscape (479:342) artwork frame, where `object-fit: cover`
   *  crops a square cover top/bottom. Separate values because the Desktop
   *  and Mobile artwork are separate elements and may need different
   *  framing. Missing → `ARTWORK_POSITION_DEFAULT` (`center center`). */
  artworkPositionDesktop?: string
  artworkPositionMobile?: string
  /** Optional source for native audio playback. */
  audioSrc?: string
  /** The mood playlist this track belongs to. */
  mood?: MoodId
}

export const ARTWORK_POSITION_DEFAULT = "center center"

/** Returns the production playlist for the selected mood. */
export function playlistForMood(mood: MoodId): PlayerTrack[] {
  if (mood === "happy") return happyTracks
  if (mood === "melancholic") return melancholicTracks
  return chillTracks
}
