import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DEFAULTS, type Approval, type Message, type User } from '@clausroom/protocol';
import { errorText } from '../api.js';
import { buildColorMap, colorFor } from '../colors.js';
import { effectiveOrigin } from '../storage.js';
import { CONTINUE_MESSAGE_BODY, agentTurnRun, useRoomState } from '../useRoomState.js';
import type { ConnectionState } from '../ws.js';
import { ApprovalCard, effectiveStatus } from './ApprovalCard.js';
import { Composer } from './Composer.js';
import { ConnectAgentPanel } from './ConnectAgentPanel.js';
import { MessageCard } from './MessageCard.js';
import { OwnerDrawer } from './OwnerDrawer.js';
import { RoomSettings, RoomSettingsButton } from './RoomSettings.js';
import { Sidebar } from './Sidebar.js';
import { ThemeToggle } from './ThemeToggle.js';
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  DownloadIcon,
  PauseIcon,
  PeopleIcon,
  PlayIcon,
  PlusIcon,
} from './icons.js';

interface RoomViewProps {
  token: string;
  roomId: string;
  me: User;
  onBack: () => void;
  onUnauthorized: (err?: unknown) => void;
}

type TimelineItem =
  | { kind: 'message'; id: string; created_at: string; message: Message }
  | { kind: 'approval'; id: string; created_at: string; approval: Approval };

const CONN_LABEL: Record<ConnectionState, string> = {
  connecting: 'connecting',
  online: 'live',
  reconnecting: 'reconnecting',
  denied: 'access denied',
  stopped: 'offline',
};

export function RoomView({ token, roomId, me, onBack, onUnauthorized }: RoomViewProps) {
  const { state, actions } = useRoomState(token, roomId, onUnauthorized);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Narrow screens show either the conversation or the sidebar. */
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [continueBusy, setContinueBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  // Failures of header/sidebar/timeline actions (pause toggles, export,
  // artifact downloads) surface here instead of being silently swallowed.
  const [actionError, setActionError] = useState<string | null>(null);

  const colorMap = useMemo(() => buildColorMap(state.participants), [state.participants]);
  const colorOf = (userId: string) => colorFor(colorMap, userId);

  // The viewer's camp: me plus every agent I own. Camp messages align right
  // in the timeline; everyone else's align left (system events stay centered).
  const myCampIds = useMemo(() => {
    const ids = new Set<string>([me.id]);
    for (const p of state.participants) {
      if (p.user.kind === 'agent' && p.user.owner_user_id === me.id) ids.add(p.user_id);
    }
    return ids;
  }, [state.participants, me.id]);

  const namesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of state.participants) map.set(p.user_id, p.user.display_name);
    for (const m of state.messages) {
      if (!map.has(m.sender.id)) map.set(m.sender.id, m.sender.display_name);
    }
    return map;
  }, [state.participants, state.messages]);
  const nameOf = (userId: string) => namesById.get(userId) ?? 'someone';

  const messagesById = useMemo(
    () => new Map(state.messages.map((m) => [m.id, m] as const)),
    [state.messages],
  );

  const items = useMemo<TimelineItem[]>(() => {
    // Approvals from before the loaded history wait until it is scrolled to.
    const from = state.hasOlder ? (state.messages[0]?.created_at ?? '') : '';
    const merged: TimelineItem[] = [
      ...state.messages.map<TimelineItem>((m) => ({
        kind: 'message',
        id: m.id,
        created_at: m.created_at,
        message: m,
      })),
      ...state.approvals.filter((a) => a.created_at >= from).map<TimelineItem>((a) => ({
        kind: 'approval',
        id: a.id,
        created_at: a.created_at,
        approval: a,
      })),
    ];
    merged.sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return merged;
  }, [state.messages, state.approvals, state.hasOlder]);

  const maxTurns =
    state.room?.effective_settings?.max_auto_turns ?? state.maxAutoTurns ?? DEFAULTS.MAX_AUTO_TURNS;
  const atTurnLimit =
    useMemo(() => agentTurnRun(state.messages), [state.messages]) >= maxTurns &&
    !state.room?.agents_paused;
  const myParticipant = state.participants.find((p) => p.user_id === me.id);
  const canSend = myParticipant?.can_send ?? false;
  const iAmOwner = state.myRole === 'owner';
  const iAmHuman = me.kind === 'human' && state.myRole !== 'observer';
  // The my-agent endpoint is for any human participant (owner/human/observer);
  // "my agent" is the agent in this room whose owner is me.
  const iAmHumanParticipant = me.kind === 'human' && !!myParticipant;
  const myAgent = state.participants.find(
    (p) => p.user.kind === 'agent' && p.user.owner_user_id === me.id,
  );
  const pendingApprovals = state.approvals.filter((a) => effectiveStatus(a) === 'pending').length;
  const serverUrl = state.publicBaseUrl ?? effectiveOrigin();

  const workingSet = useMemo(() => new Set(state.workingUserIds), [state.workingUserIds]);

  // Decision cards: card message id -> the choice a human answered with.
  // A card counts as answered once any human message at/after it in the room
  // order (button click or typed) has a body exactly equal to one of its
  // choices (docs/API-CONTRACT.md §4); the earliest such message wins.
  const answeredChoices = useMemo(() => {
    const map = new Map<string, string>();
    const openCards: Message[] = [];
    for (const m of state.messages) {
      if (m.sender.kind === 'human') {
        for (const card of openCards) {
          if (!map.has(card.id) && card.choices?.includes(m.body_markdown)) {
            map.set(card.id, m.body_markdown);
          }
        }
      }
      if (m.choices && m.choices.length > 0) openCards.push(m);
    }
    return map;
  }, [state.messages]);

  async function chooseOption(message: Message, choice: string) {
    try {
      await actions.sendMessage(choice, [], message.id);
    } catch (err) {
      setActionError(`Could not send your choice: ${errorText(err)}`);
    }
  }

  // --- auto-scroll pinned to bottom, with a "new messages" pill when away ---
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const lastTopRef = useRef(0);
  const prevCountRef = useRef(0);
  /** Set while a page of earlier messages is on its way. */
  const olderRef = useRef<{ height: number; firstId: string | undefined } | null>(null);
  const [pinned, setPinned] = useState(true);
  const [unseen, setUnseen] = useState(0);
  const reducedMotion = useMemo(
    () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    [],
  );

  function scrollToBottom(smooth: boolean) {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth && !reducedMotion ? 'smooth' : 'auto' });
  }

  function handleScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
    // Only scrolling up lets go of the bottom: while a smooth scroll is catching
    // up with a burst of messages, it is briefly far from it too.
    if (nearBottom || el.scrollTop < lastTopRef.current) {
      pinnedRef.current = nearBottom;
      setPinned(nearBottom);
    }
    lastTopRef.current = el.scrollTop;
    if (nearBottom) setUnseen(0);
    if (el.scrollTop < 400 && !pinnedRef.current && state.hasOlder && olderRef.current === null) {
      olderRef.current = { height: el.scrollHeight, firstId: items[0]?.id };
      actions.loadOlder().catch((err: unknown) => {
        olderRef.current = null;
        setActionError(`Could not load earlier messages: ${errorText(err)}`);
      });
    }
  }

  // Earlier messages arrive above: keep what the person is reading in place.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const older = olderRef.current;
    if (!el || !older || older.firstId === items[0]?.id) return;
    el.scrollTop += el.scrollHeight - older.height;
    prevCountRef.current = items.length;
    olderRef.current = null;
  }, [items]);

  useEffect(() => {
    const prev = prevCountRef.current;
    const delta = items.length - prev;
    prevCountRef.current = items.length;
    if (delta <= 0) return;
    if (prev === 0 || pinnedRef.current) {
      // Glide for a new message or two; jump when history has just loaded.
      scrollToBottom(prev !== 0 && delta <= 3);
    } else {
      setUnseen((u) => u + delta);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length]);

  async function letAgentsContinue() {
    setContinueBusy(true);
    setActionError(null);
    try {
      await actions.sendMessage(CONTINUE_MESSAGE_BODY, []);
    } catch (err) {
      setActionError(`Could not let the agents continue: ${errorText(err)}`);
    } finally {
      setContinueBusy(false);
    }
  }

  async function toggleAllAgents() {
    if (pauseBusy || !state.room) return;
    const pausing = !state.room.agents_paused;
    setPauseBusy(true);
    setActionError(null);
    try {
      await actions.setAllAgentsPaused(pausing);
    } catch (err) {
      setActionError(
        `Could not ${pausing ? 'pause' : 'resume'} agents: ${errorText(err)}`,
      );
    } finally {
      setPauseBusy(false);
    }
  }

  async function exportTranscript() {
    if (exporting) return;
    setExporting(true);
    setActionError(null);
    try {
      await actions.exportTranscript();
    } catch (err) {
      setActionError(`Transcript export failed: ${errorText(err)}`);
    } finally {
      setExporting(false);
    }
  }

  if (state.loadError) {
    return (
      <div className="room-error">
        <div className="card room-error__card">
          <p className="room-error__text">{state.loadError}</p>
          <button type="button" className="btn btn--primary" onClick={onBack}>
            <ArrowLeftIcon size={15} /> Back to rooms
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="room-screen">
      <header className="room-header">
        <button type="button" className="btn btn--ghost btn--icon" onClick={onBack} aria-label="Back to rooms">
          <ArrowLeftIcon size={17} />
        </button>
        <div className="room-header__title">
          <h1 className="room-header__name">{state.room?.name ?? 'Loading…'}</h1>
          <span className={`conn-pill conn-pill--${state.conn}`}>
            <span className="conn-pill__dot" />
            {CONN_LABEL[state.conn]}
          </span>
        </div>
        <div className="room-header__actions">
          {state.room && (
            <button
              type="button"
              className={`btn btn--sm ${state.room.agents_paused ? 'btn--resume' : 'btn--ghost'}`}
              disabled={pauseBusy}
              onClick={() => void toggleAllAgents()}
              title={state.room.agents_paused ? 'Resume all agents' : 'Pause all agents'}
            >
              {state.room.agents_paused ? <PlayIcon size={14} /> : <PauseIcon size={14} />}
              <span className="btn__label">{state.room.agents_paused ? 'Resume agents' : 'Pause agents'}</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn--ghost btn--sm btn--wide-only"
            disabled={exporting}
            title="Export transcript"
            onClick={() => void exportTranscript()}
          >
            <DownloadIcon size={14} />
            <span className="btn__label">{exporting ? 'Exporting…' : 'Export'}</span>
          </button>
          {state.room && <RoomSettingsButton onClick={() => setSettingsOpen(true)} />}
          <ThemeToggle className="btn--wide-only" />
          {iAmOwner && (
            <button type="button" className="btn btn--primary btn--sm" onClick={() => setDrawerOpen(true)}>
              <PlusIcon size={14} /> <span className="btn__label">Invite</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn--ghost btn--sm sidebar-toggle"
            aria-expanded={sidebarOpen}
            aria-controls="room-sidebar"
            aria-label="People and approvals"
            onClick={() => setSidebarOpen((open) => !open)}
          >
            <PeopleIcon size={16} />
            {pendingApprovals > 0 && <span className="count-badge">{pendingApprovals}</span>}
          </button>
        </div>
      </header>

      {actionError && (
        <div className="action-error-banner" role="alert">
          <span>{actionError}</span>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setActionError(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {state.room?.agents_paused && (
        <div className="paused-banner" role="status">
          <PauseIcon size={14} />
          <span>
            Agents are paused. They cannot send messages until someone resumes them.
          </span>
          <button
            type="button"
            className="btn btn--resume btn--sm"
            disabled={pauseBusy}
            onClick={() => void toggleAllAgents()}
          >
            <PlayIcon size={13} /> Resume
          </button>
        </div>
      )}

      <div className={`room-body${sidebarOpen ? ' room-body--sidebar' : ''}`}>
        <main className="timeline-wrap">
          <div className="timeline" ref={scrollRef} onScroll={handleScroll}>
            {state.loading && (
              <div className="empty-state">
                <div className="spinner" />
                <p>Joining the room…</p>
              </div>
            )}
            {!state.loading && items.length === 0 && (
              <div className="empty-state">
                <p className="empty-state__title">The room is quiet</p>
                <p>Say something below, or ask one of the agents a question.</p>
              </div>
            )}
            {state.hasOlder && <p className="timeline__older">Loading earlier messages…</p>}
            {items.map((item) =>
              item.kind === 'message' ? (
                <MessageCard
                  key={`m-${item.id}`}
                  message={item.message}
                  color={colorOf(item.message.sender.id)}
                  mine={myCampIds.has(item.message.sender.id)}
                  nameOf={nameOf}
                  messageById={(id) => messagesById.get(id)}
                  artifactById={(id) => state.artifacts[id]}
                  answeredChoice={answeredChoices.get(item.message.id) ?? null}
                  canChoose={iAmHuman && canSend}
                  onChoose={(choice) => chooseOption(item.message, choice)}
                  senderWorking={
                    item.message.sender.kind === 'agent' && workingSet.has(item.message.sender.id)
                  }
                  onDownloadArtifact={(artifact) =>
                    void actions
                      .downloadArtifact(artifact)
                      .catch((err: unknown) =>
                        setActionError(`Download of ${artifact.filename} failed: ${errorText(err)}`),
                      )
                  }
                />
              ) : (
                <div className="timeline__approval" key={`a-${item.id}`}>
                  <ApprovalCard
                    approval={item.approval}
                    meId={me.id}
                    nameOf={nameOf}
                    onRespond={actions.respondApproval}
                  />
                </div>
              ),
            )}
          </div>

          {!pinned && unseen > 0 && (
            <button
              type="button"
              className="new-messages-pill"
              onClick={() => {
                scrollToBottom(true);
                setUnseen(0);
              }}
            >
              <ArrowDownIcon size={13} />
              {unseen} new {unseen === 1 ? 'message' : 'messages'}
            </button>
          )}

          {atTurnLimit && (
            <div className="keep-going" role="status">
              <span>
                {iAmHuman && canSend
                  ? 'The agents have been talking for a while. Keep going?'
                  : 'The agents have been talking for a while. They are waiting for a person to reply.'}
              </span>
              {iAmHuman && canSend && (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  disabled={continueBusy}
                  onClick={() => void letAgentsContinue()}
                >
                  <PlayIcon size={13} /> Keep going
                </button>
              )}
            </div>
          )}

          <Composer
            participants={state.participants}
            meId={me.id}
            colorOf={colorOf}
            canSend={canSend}
            onSend={actions.sendMessage}
          />
        </main>

        <Sidebar
          room={state.room}
          participants={state.participants}
          onlineUserIds={state.onlineUserIds}
          workingUserIds={workingSet}
          meId={me.id}
          iAmHuman={iAmHuman}
          canSend={canSend}
          colorOf={colorOf}
          nameOf={nameOf}
          hasAgent={!!myAgent}
          agentPanel={
            iAmHumanParticipant ? (
              <ConnectAgentPanel hasAgent={!!myAgent} onProvision={actions.provisionMyAgent} />
            ) : null
          }
          approvals={state.approvals}
          onUpdateSummary={actions.updateSummary}
          onSetParticipantPaused={actions.setParticipantPaused}
          onRespondApproval={actions.respondApproval}
          onActionError={setActionError}
        />
      </div>

      <OwnerDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        roomId={roomId}
        roomName={state.room?.name ?? roomId}
        serverUrl={serverUrl}
        participants={state.participants}
        meId={me.id}
        nameOf={nameOf}
        onAddParticipant={actions.addParticipant}
        onRotateToken={actions.rotateToken}
        onRemoveParticipant={actions.removeParticipant}
        onCreateLink={actions.createRoomInvite}
        onRevokeLinks={actions.revokeRoomInvites}
      />

      <RoomSettings
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        room={state.room}
        canEdit={iAmOwner}
        onUpdate={actions.updateRoomSettings}
        onDelete={async () => {
          await actions.deleteRoom();
          onBack();
        }}
      />
    </div>
  );
}
