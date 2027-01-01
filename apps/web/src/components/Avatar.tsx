import { initials } from '../format.js';
import { Crab } from './Crab.js';

interface AvatarProps {
  id: string;
  name: string;
  isAgent: boolean;
  /** Undefined hides the presence mark. */
  online?: boolean;
  working?: boolean;
}

/** People are round, agents are pixels: the rule the whole interface follows. */
export function Avatar({ id, name, isAgent, online, working = false }: AvatarProps) {
  const status = working ? 'working' : online ? 'online' : 'offline';
  return (
    <span className={`avatar avatar--${isAgent ? 'agent' : 'human'}`}>
      {isAgent ? <Crab id={id} working={working} /> : <span aria-hidden="true">{initials(name)}</span>}
      {online !== undefined && (
        <span className={`presence presence--${status}`} role="img" aria-label={status} title={status} />
      )}
    </span>
  );
}
