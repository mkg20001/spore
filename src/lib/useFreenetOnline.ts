import { useSyncExternalStore } from 'react';
import { lobby } from './freenetLobby';

const subscribe = (onChange: () => void) => lobby.subscribe(onChange);

/** Whether the Freenet node answers (the lobby connection retries every few seconds); null until first known. */
export const useFreenetOnline = (): boolean | null => useSyncExternalStore(subscribe, () => lobby.nodeOnline);
