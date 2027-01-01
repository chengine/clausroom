import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DEFAULTS, type Message, type User } from '@clausroom/protocol';
import { authConfig, errorText } from '../api.js';
import { buildColorMap, colorFor } from '../colors.js';
import { preview } from '../format.js';
import { effectiveOrigin } from '../storage.js';
import { useAttention, type News } from '../useAttention.js';
import { CONTINUE_MESSAGE_BODY, agentTurnRun, useRoomState } from '../useRoomState.js';
import type { ConnectionState } from '../ws.js';
import { ApprovalCard, effectiveStatus, requestText } from './ApprovalCard.js';
import { Composer } from './Composer.js';
import { ConnectAgentPanel } from './ConnectAgentPanel.js';
import { DraftCard } from './DraftCard.js';
import { MessageCard, isSuggestions } from './MessageCard.js';
import { NotificationSettings } from './NotificationSettings.js';
import { OwnerDrawer } from './OwnerDrawer.js';
import { RoomSettings, RoomSettingsButton } from './RoomSettings.js';
import { Sidebar } from './Sidebar.js';
import { EmailLinkForm } from './SignInOptions.js';
import { ThemeToggle } from './ThemeToggle.js';
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  DownloadIcon,
  PauseIcon,
  PeopleIcon,
  PlayIcon,
  PlusIcon,
  XIcon,
} from './icons.js';

interface RoomViewProps {
  token: string;
  roomId: string;
  me: User;
  onBack: () => void;
  onUnauthorized: (err?: unknown) => void;
}

/** To tap when nobody has said anything yet and the agent did not introduce itself. */
const FIRST_QUESTIONS = ['What can you help me with?', 'What is done so far?', 'What is still left to do?'];

const CONN_LABEL: Record<ConnectionState, string> = {
  connecting: 'connecting',
  online: 'live',
  reconnecting: 'reconnecting',
  denied: 'access denied',
  stopped: 'offline',
};

export function RoomView({ token, roomId, me, onBack, onUnauthorized }: RoomViewProps) {
  const { state, actions, markSeen } = useRoomState(token, roomId, onUnauthorized);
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

  const items = state.messages;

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
  const agents = state.participants.filter((p) => p.user.kind === 'agent');
  const pending = state.approvals.filter((a) => effectiveStatus(a) === 'pending');
  const forMe = pending.filter((a) => a.reviewer_user_id === me.id);

  /** What the room is waiting for, for those who cannot do anything about it. */
  const waiting = [
    ...agents
      .filter((p) => (state.checking[p.user_id] ?? 0) > 0 && p.user.owner_user_id !== me.id)
      .map((p) => `${nameOf(p.user.owner_user_id ?? '')} is checking an answer from ${p.user.display_name}.`),
    ...pending
      .filter((a) => a.reviewer_user_id !== me.id)
      .map(
        (a) =>
          `${nameOf(a.requested_by)} asked ${nameOf(a.reviewer_user_id)} to let it ${requestText(a).replace('your', 'their')}.`,
      ),
  ];
  const lastSpoken = state.messages.findLast((m) => m.message_type !== 'system_event');
  const allAsleep = agents.length > 0 && !agents.some((p) => state.onlineUserIds.includes(p.user_id));
  if (allAsleep && lastSpoken?.sender.kind === 'human' && waiting.length + state.drafts.length === 0) {
    waiting.push(
      agents.length === 1
        ? `${agents[0]?.user.display_name} is asleep. It answers when it wakes up.`
        : 'The agents are asleep. They answer when they wake up.',
    );
  }

  const newestDraft = state.drafts.at(-1);
  const newestRequest = forMe.at(-1);
  const newestMessage = state.messages.findLast(
    (m) => m.message_type !== 'system_event' && !myCampIds.has(m.sender.id),
  );
  const newsSource = [newestDraft, newestRequest, newestMessage]
    .filter((n) => n !== undefined)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .at(-1);
  const news = useMemo<News | null>(() => {
    if (!newsSource) return null;
    if (newsSource === newestMessage) {
      return {
        id: newsSource.id,
        title: newestMessage.sender.display_name,
        text: preview(newestMessage.body_markdown, 160),
      };
    }
    return { id: newsSource.id, title: state.room?.name ?? 'clausroom', text: 'Something is waiting for your OK.' };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newsSource?.id]);
  useAttention({
    ready: !state.loading && state.conn === 'online',
    roomName: state.room?.name ?? 'clausroom',
    newest: news,
    markSeen,
  });

  /** A guest who has asked something may want to hear about the answer. */
  const [emailOffered, setEmailOffered] = useState(false);
  const [emailDismissed, setEmailDismissed] = useState(false);
  useEffect(() => {
    if (me.guest) void authConfig().then((c) => setEmailOffered(c.email), () => undefined);
  }, [me.guest]);
  const offerEmail =
    emailOffered && !emailDismissed && state.messages.some((m) => m.sender.id === me.id);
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
          if (!map.has(card.id) && card.choices && !isSuggestions(card.choices) && card.choices.includes(m.body_markdown)) {
            map.set(card.id, m.body_markdown);
          }
        }
      }
      if (m.choices && m.choices.length > 0) openCards.push(m);
    }
    return map;
  }, [state.messages]);

  async function chooseOption(message: Message | null, choice: string) {
    try {
      await actions.sendMessage(choice, [], message?.id);
    } catch (err) {
      setActionError(`Could not send that: ${errorText(err)}`);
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

  // What shows below the conversation takes room from it: keep the last message in view.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [state.loadError]);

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
            aria-label="People and settings"
            onClick={() => setSidebarOpen((open) => !open)}
          >
            <PeopleIcon size={16} />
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
                {agents.length > 0 ? (
                  <>
                    <p className="empty-state__title">What would you like to know?</p>
                    <p>Tap a question, or write your own below.</p>
                    <div className="choice-row choice-row--center">
                      {FIRST_QUESTIONS.map((question) => (
                        <button
                          key={question}
                          type="button"
                          className="choice-pill"
                          disabled={!canSend}
                          onClick={() => void chooseOption(null, question)}
                        >
                          {question}
                        </button>
                      ))}
                    </div>
                  </>
                ) : iAmOwner ? (
                  <>
                    <p className="empty-state__title">Two steps and you’re ready</p>
                    <p>Add your agent, so that it can answer. Then invite someone to ask.</p>
                    <button type="button" className="btn sidebar-toggle" onClick={() => setSidebarOpen(true)}>
                      Add my agent
                    </button>
                  </>
                ) : (
                  <>
                    <p className="empty-state__title">You’re early</p>
                    <p>No agent is here yet. Write your question below and it will be waiting for them.</p>
                  </>
                )}
              </div>
            )}
            {state.hasOlder && <p className="timeline__older">Loading earlier messages…</p>}
            {items.map((message) => (
              <MessageCard
                key={message.id}
                message={message}
                color={colorOf(message.sender.id)}
                mine={myCampIds.has(message.sender.id)}
                nameOf={nameOf}
                messageById={(id) => messagesById.get(id)}
                artifactById={(id) => state.artifacts[id]}
                answeredChoice={answeredChoices.get(message.id) ?? null}
                canChoose={iAmHuman && canSend}
                onChoose={(choice) => chooseOption(message, choice)}
                senderWorking={
                  message.sender.kind === 'agent' && workingSet.has(message.sender.id)
                }
                onDownloadArtifact={(artifact) =>
                  void actions
                    .downloadArtifact(artifact)
                    .catch((err: unknown) =>
                      setActionError(`Download of ${artifact.filename} failed: ${errorText(err)}`),
                    )
                }
              />
            ))}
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

          {(state.drafts.length > 0 || forMe.length > 0) && (
            <div className="needs-you" role="region" aria-label="Needs you">
              {state.drafts.map((draft) => (
                <DraftCard
                  key={draft.id}
                  draft={draft}
                  agentName={nameOf(draft.agent_user_id)}
                  replyTo={draft.reply_to_message_id ? messagesById.get(draft.reply_to_message_id) : undefined}
                  onRespond={actions.respondDraft}
                />
              ))}
              {forMe.map((approval) => (
                <ApprovalCard
                  key={approval.id}
                  approval={approval}
                  agentName={nameOf(approval.requested_by)}
                  onRespond={actions.respondApproval}
                />
              ))}
            </div>
          )}

          {waiting.length > 0 && (
            <div className="waiting-for" role="status">
              {waiting.map((line) => (
                <p key={line}>{line}</p>
              ))}
            </div>
          )}

          {offerEmail && (
            <div className="offer-email">
              <EmailLinkForm
                label="Want an email when someone answers?"
                button="Email me"
                token={token}
                sent="Open the link in the email and we will tell you about new answers."
              />
              <button
                type="button"
                className="btn btn--ghost btn--icon"
                aria-label="No thanks"
                onClick={() => setEmailDismissed(true)}
              >
                <XIcon size={16} />
              </button>
            </div>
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
          iAmOwner={iAmOwner}
          canSend={canSend}
          colorOf={colorOf}
          nameOf={nameOf}
          hasAgent={!!myAgent}
          agentPanel={
            iAmHumanParticipant ? (
              <ConnectAgentPanel hasAgent={!!myAgent} quiet={!iAmOwner} onProvision={actions.provisionMyAgent} />
            ) : null
          }
          onUpdateSummary={actions.updateSummary}
          onSetParticipantPaused={actions.setParticipantPaused}
          onSetCheckFirst={actions.setCheckFirst}
          notifications={<NotificationSettings token={token} roomId={roomId} />}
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
