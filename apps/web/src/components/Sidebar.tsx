import { useState, type CSSProperties, type ReactNode } from 'react';
import type { Approval, Participant, Room } from '@clausroom/protocol';
import { errorText } from '../api.js';
import { ApprovalCard, effectiveStatus } from './ApprovalCard.js';
import { Avatar } from './Avatar.js';
import { RoomSummary } from './RoomSummary.js';
import { PauseIcon, PlayIcon } from './icons.js';

interface SidebarProps {
  room: Room | null;
  participants: Participant[];
  onlineUserIds: string[];
  /** Users currently reporting 'working' activity (agents, in practice). */
  workingUserIds: ReadonlySet<string>;
  meId: string;
  iAmHuman: boolean;
  /** Viewer is a human participant with can_send (summary edit / continue). */
  canSend: boolean;
  colorOf: (userId: string) => string;
  nameOf: (userId: string) => string;
  turnRun: number;
  maxTurns: number;
  approvals: Approval[];
  onUpdateSummary: (summaryMarkdown: string | null) => Promise<void>;
  /** Posts the canonical Continue message, resetting the agent turn run. */
  onContinue: () => Promise<void>;
  onSetParticipantPaused: (userId: string, paused: boolean) => Promise<void>;
  onRespondApproval: (approvalId: string, decision: 'approved' | 'denied') => Promise<void>;
  /** Surface an action failure to the human (never swallow pause errors). */
  onActionError: (message: string) => void;
  /** "Connect your agent" panel, rendered for human participants (null otherwise). */
  agentPanel?: ReactNode;
  hasAgent: boolean;
}

export function Sidebar({
  room,
  participants,
  onlineUserIds,
  workingUserIds,
  meId,
  iAmHuman,
  canSend,
  colorOf,
  nameOf,
  turnRun,
  maxTurns,
  approvals,
  onUpdateSummary,
  onContinue,
  onSetParticipantPaused,
  onRespondApproval,
  onActionError,
  agentPanel,
  hasAgent,
}: SidebarProps) {
  const [pauseBusy, setPauseBusy] = useState<string | null>(null);
  const [continueBusy, setContinueBusy] = useState(false);
  const online = new Set(onlineUserIds);

  // Everyone's agents sit under the person who steers them.
  const byJoined = [...participants].sort(
    (a, b) =>
      Number(b.role === 'owner') - Number(a.role === 'owner') ||
      a.user.created_at.localeCompare(b.user.created_at) ||
      a.user_id.localeCompare(b.user_id),
  );
  const isAgentOf = (p: Participant, owner: Participant) =>
    p.user.kind === 'agent' && p.user.owner_user_id === owner.user_id;
  const crews = byJoined
    .filter((p) => p.user.kind !== 'agent' || !byJoined.some((owner) => isAgentOf(p, owner)))
    .map((lead) => [lead, ...byJoined.filter((p) => isAgentOf(p, lead))]);

  const pending = approvals.filter((a) => effectiveStatus(a) === 'pending');

  async function togglePause(p: Participant) {
    if (pauseBusy) return;
    setPauseBusy(p.user_id);
    try {
      await onSetParticipantPaused(p.user_id, !p.paused);
    } catch (err) {
      onActionError(
        `Could not ${p.paused ? 'resume' : 'pause'} ${p.user.display_name}: ${errorText(err)}`,
      );
    } finally {
      setPauseBusy(null);
    }
  }

  async function grantContinue() {
    if (continueBusy) return;
    setContinueBusy(true);
    try {
      await onContinue();
    } catch (err) {
      onActionError(`Could not grant more agent turns: ${errorText(err)}`);
    } finally {
      setContinueBusy(false);
    }
  }

  function describe(p: Participant): string {
    if (p.user.kind === 'agent') return online.has(p.user_id) ? 'connected' : 'not connected';
    const role = p.role === 'human' ? 'guest' : p.role;
    return p.user_id === meId ? `you, ${role}` : role;
  }

  return (
    <aside className="sidebar" id="room-sidebar">
      {!hasAgent && agentPanel}

      <section className="sidebar__section">
        <h2 className="sidebar__title">In this room</h2>
        <ul className="crew-list">
          {crews.map((crew) => (
            <li key={crew[0]?.user_id} className="crew">
              {crew.map((p) => {
                const isAgent = p.user.kind === 'agent';
                const working = isAgent && workingUserIds.has(p.user_id);
                return (
                  <div
                    key={p.user_id}
                    className={`participant${isAgent ? ' participant--agent' : ''}`}
                    style={{ '--pc': colorOf(p.user_id) } as CSSProperties}
                  >
                    <Avatar
                      id={p.user_id}
                      name={p.user.display_name}
                      isAgent={isAgent}
                      online={online.has(p.user_id)}
                      working={working}
                    />
                    <span className="participant__info">
                      <span className="participant__name" title={p.user.display_name}>
                        {p.user.display_name}
                      </span>
                      <span className="participant__meta">
                        {working ? 'working…' : describe(p)}
                      </span>
                    </span>
                    {isAgent &&
                      (iAmHuman ? (
                        <button
                          type="button"
                          className={`btn btn--sm ${p.paused ? 'btn--resume' : 'btn--ghost'}`}
                          disabled={pauseBusy === p.user_id}
                          onClick={() => void togglePause(p)}
                          aria-label={`${p.paused ? 'Resume' : 'Pause'} ${p.user.display_name}`}
                        >
                          {p.paused ? <PlayIcon size={13} /> : <PauseIcon size={13} />}
                          {p.paused ? 'Resume' : 'Pause'}
                        </button>
                      ) : (
                        p.paused && <span className="pill pill--warn">paused</span>
                      ))}
                  </div>
                );
              })}
            </li>
          ))}
        </ul>
      </section>

      <section className="sidebar__section">
        <h2 className="sidebar__title">Agent turns</h2>
        <div
          className="turn-budget"
          role="meter"
          aria-valuemin={0}
          aria-valuemax={maxTurns}
          aria-valuenow={Math.min(turnRun, maxTurns)}
          aria-label="Consecutive agent messages"
        >
          <div className="turn-budget__track">
            {Array.from({ length: maxTurns }, (_, i) => (
              <span
                key={i}
                className={`turn-budget__seg${i < turnRun ? ' turn-budget__seg--used' : ''}${
                  turnRun >= maxTurns ? ' turn-budget__seg--maxed' : ''
                }`}
              />
            ))}
          </div>
          <span className="turn-budget__label">
            {Math.min(turnRun, maxTurns)} / {maxTurns}
          </span>
        </div>
        <p className="sidebar__hint">
          {turnRun >= maxTurns
            ? 'Agents are waiting for a person to say something.'
            : 'Messages agents have sent since a person last spoke.'}
        </p>
        {turnRun >= maxTurns && iAmHuman && canSend && (
          <button
            type="button"
            className="btn continue-btn"
            disabled={continueBusy}
            onClick={() => void grantContinue()}
          >
            <PlayIcon size={14} />
            {continueBusy ? 'Continuing…' : 'Let agents continue'}
          </button>
        )}
      </section>

      {pending.length > 0 && (
        <section className="sidebar__section">
          <h2 className="sidebar__title">
            Waiting for approval <span className="count-badge">{pending.length}</span>
          </h2>
          <div className="sidebar__approvals">
            {pending.map((a) => (
              <ApprovalCard
                key={a.id}
                approval={a}
                meId={meId}
                nameOf={nameOf}
                onRespond={onRespondApproval}
                compact
              />
            ))}
          </div>
        </section>
      )}

      {room && (
        <RoomSummary
          room={room}
          canEdit={iAmHuman && canSend}
          nameOf={nameOf}
          onSave={onUpdateSummary}
        />
      )}

      {hasAgent && agentPanel}
    </aside>
  );
}
