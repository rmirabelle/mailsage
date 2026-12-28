import { ArrowCounterClockwise, ArrowLeft, ArrowRight, Check, CheckCircle, Prohibit, Trash, X } from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from "react";
import { messagesFromBlocked, prefetchMessages, senderKey, type Folder, type MessageHeader, type ReplyMode } from "../lib/mail";
import { BlockDialog } from "./BlockDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import { MessagePreview } from "./MessagePreview";

interface Props {
  folder: Folder;
  /** The messages of the folder, newest first, starting at the selected message. */
  initialMessages: MessageHeader[];
  /** The last error of the message list, such as a delete that the server refused. */
  error: string | null;
  onSeen: (message: MessageHeader, seen: boolean) => void;
  onStar: (message: MessageHeader, flagged: boolean) => void;
  onReply: (message: MessageHeader, mode: ReplyMode) => void;
  /** Deletes the message at once, with no question. Never called for the trash folder. */
  onDelete: (message: MessageHeader) => Promise<void> | void;
  /** Moves a deleted message back from the trash. Resolves with the message in this folder, or null after a failure. */
  onRestore: (message: MessageHeader) => Promise<MessageHeader | null>;
  /** All the messages of the folder, to count the emails of one sender. */
  allMessages: MessageHeader[];
  /** Deletes all emails from the sender of this message in the folder. */
  onDeleteFromSender: (message: MessageHeader) => Promise<void> | void;
  /** Blocks the sender of this message. With `deleteEmails`, their emails in the folder move to the trash first. */
  onBlockSender: (message: MessageHeader, deleteEmails: boolean) => Promise<void> | void;
  onExit: () => void;
}

type CardDrag = { dx: number; dy: number; active: boolean };
type Direction = "left" | "right";
/** Long enough for the card to fly out of sight, short enough to feel quick. */
const FLY_OUT_MS = 190;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * The swipe mode: one message at a time, with the secure preview.
 * Swipe left to move the message to the trash, swipe right to keep it.
 * The messages in the trash cannot be swiped left, because that would
 * delete them for good.
 */
export function SwipeMode({ folder, initialMessages, error, onSeen, onStar, onReply, onDelete, onRestore, allMessages, onDeleteFromSender, onBlockSender, onExit }: Props) {
  const [queue, setQueue] = useState<MessageHeader[]>(initialMessages);
  const [index, setIndex] = useState(0);
  const [drag, setDrag] = useState<CardDrag>({ dx: 0, dy: 0, active: false });
  const [leaving, setLeaving] = useState<Direction | null>(null);
  const [kept, setKept] = useState(0);
  const [deleted, setDeleted] = useState(0);
  /** The last message that the user deleted, and where it was in the queue. */
  const [undo, setUndo] = useState<{ index: number; message: MessageHeader } | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  /** The delete that the server is still doing. Undo waits for it first. */
  const deletePromise = useRef<Promise<unknown>>(Promise.resolve());
  const [actionBusy, setActionBusy] = useState(false);
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);
  const [blocking, setBlocking] = useState<{ message: MessageHeader; entry: string; count: number } | null>(null);
  /** Changes that the user made here, so that the card shows them at once. */
  const [overrides, setOverrides] = useState<Readonly<Record<number, { seen?: boolean; flagged?: boolean }>>>({});
  const cardRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const canDelete = folder.role !== "trash";
  const raw = index < queue.length ? queue[index] : null;
  const current = useMemo(() => {
    if (!raw) return null;
    const change = overrides[raw.uid];
    return change ? { ...raw, ...change } : raw;
  }, [raw, overrides]);
  const next = index + 1 < queue.length ? queue[index + 1] : null;
  const done = current === null;
  const currentSenderKey = current ? senderKey(current) : "";
  const senderCount = useMemo(
    () => currentSenderKey === "" ? 0 : allMessages.filter((message) => senderKey(message) === currentSenderKey).length,
    [allMessages, currentSenderKey]
  );
  const currentAddress = current ? current.from_address.trim().toLowerCase() : "";
  const senderLabel = current ? (current.from_name || current.from_address || "(no sender)") : "";

  /* Loads the next few messages into memory, so that each card shows at once. */
  useEffect(() => {
    const upcoming = queue.slice(index + 1, index + 4).map((message) => message.uid);
    if (upcoming.length > 0) void prefetchMessages(folder.id, upcoming);
  }, [folder.id, queue, index]);

  const changeSeen = useCallback((message: MessageHeader, seen: boolean) => {
    setOverrides((previous) => ({ ...previous, [message.uid]: { ...previous[message.uid], seen } }));
    onSeen(message, seen);
  }, [onSeen]);

  const changeStar = useCallback((message: MessageHeader, flagged: boolean) => {
    setOverrides((previous) => ({ ...previous, [message.uid]: { ...previous[message.uid], flagged } }));
    onStar(message, flagged);
  }, [onStar]);

  const finish = useCallback((direction: Direction) => {
    if (leaving || !raw) return;
    const width = cardRef.current?.clientWidth ?? 520;
    setLeaving(direction);
    setDrag({ dx: direction === "left" ? -(width + 220) : width + 220, dy: drag.dy, active: false });
    if (direction === "left") {
      setDeleted((count) => count + 1);
      setUndo({ index, message: raw });
      deletePromise.current = Promise.resolve(onDelete(raw));
    } else {
      setUndo(null);
      setKept((count) => count + 1);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setIndex((value) => value + 1);
      setLeaving(null);
      setDrag({ dx: 0, dy: 0, active: false });
    }, FLY_OUT_MS);
  }, [leaving, raw, drag.dy, index, onDelete]);

  /** Removes the messages that match from the queue, and keeps the position of the current card. */
  const dropFromQueue = (matches: (message: MessageHeader) => boolean) => {
    const keptBefore = queue.slice(0, index).filter((entry) => !matches(entry)).length;
    setQueue(queue.filter((entry) => !matches(entry)));
    setIndex(keptBefore);
    setUndo(null);
    setDrag({ dx: 0, dy: 0, active: false });
  };

  const deleteAllFromSender = async () => {
    const message = current;
    if (!message || actionBusy) return;
    setConfirmDeleteAll(false);
    setActionBusy(true);
    try {
      await onDeleteFromSender(message);
      dropFromQueue((entry) => senderKey(entry) === senderKey(message));
    } finally {
      setActionBusy(false);
    }
  };

  const startBlockSender = () => {
    if (!current || !currentAddress || actionBusy) return;
    setBlocking({
      message: current,
      entry: currentAddress,
      count: messagesFromBlocked(allMessages, currentAddress).length
    });
  };

  const blockSender = async (deleteEmails: boolean) => {
    const request = blocking;
    if (!request) return;
    setBlocking(null);
    setActionBusy(true);
    try {
      await onBlockSender(request.message, deleteEmails);
      dropFromQueue((entry) => senderKey(entry) === senderKey(request.message));
    } finally {
      setActionBusy(false);
    }
  };

  /** Moves the last deleted message back from the trash, and shows it again as the current card. */
  const undoDelete = async () => {
    if (!undo || undoBusy || leaving) return;
    setUndoBusy(true);
    await deletePromise.current;
    const restored = await onRestore(undo.message);
    setUndoBusy(false);
    if (!restored) return;
    const position = undo.index;
    setQueue((entries) => entries.map((entry, entryIndex) => entryIndex === position ? restored : entry));
    setIndex(position);
    setDeleted((count) => Math.max(0, count - 1));
    setUndo(null);
    setDrag({ dx: 0, dy: 0, active: false });
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (leaving || !raw || event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest?.("button, a, input, textarea, select")) return;
    startRef.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ dx: 0, dy: 0, active: true });
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = startRef.current;
    if (!start || leaving) return;
    setDrag({ dx: event.clientX - start.x, dy: event.clientY - start.y, active: true });
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = startRef.current;
    if (!start) return;
    startRef.current = null;
    if (event.currentTarget.hasPointerCapture(start.pointerId)) event.currentTarget.releasePointerCapture(start.pointerId);
    const dx = event.clientX - start.x;
    const width = cardRef.current?.clientWidth ?? 520;
    const threshold = Math.min(140, width * 0.22);
    if (dx <= -threshold && canDelete) finish("left");
    else if (dx >= threshold) finish("right");
    else setDrag({ dx: 0, dy: 0, active: false });
  };

  const onPointerCancel = () => {
    startRef.current = null;
    setDrag({ dx: 0, dy: 0, active: false });
  };

  /* The wheel scrolls the message, although the drag surface is over its frame. */
  const scrollMessage = (event: ReactWheelEvent<HTMLDivElement>) => {
    const frame = cardRef.current?.querySelector("iframe");
    try {
      frame?.contentWindow?.scrollBy(0, event.deltaY);
    } catch {
      /* If the frame is not ready, the wheel does nothing. */
    }
  };

  /* Keyboard: Left deletes, Right keeps, Escape leaves the swipe mode. */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      if (document.querySelector(".about-dialog-overlay")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onExit();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (canDelete) finish("left");
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        finish("right");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canDelete, finish, onExit]);

  const deleteAmount = canDelete ? clamp(-drag.dx / 110, 0, 1) : 0;
  const keepAmount = clamp(drag.dx / 110, 0, 1);
  const cardStyle = {
    transform: `translate(${drag.dx}px, ${drag.active ? drag.dy : 0}px) rotate(${drag.dx / 30}deg)`,
    transition: drag.active ? "none" : `transform ${FLY_OUT_MS}ms ease, opacity ${FLY_OUT_MS}ms ease`,
    opacity: leaving ? 0 : 1
  };

  return (
    <section className="swipe-mode" aria-label="Swipe mode">
      <header className="swipe-top">
        <h2 className="swipe-title">{folder.name}</h2>
        {!done && <span className="swipe-count">{index + 1} of {queue.length}</span>}
        <span className="swipe-hint">
          {canDelete ? "Swipe left to delete · Swipe right to keep" : "Swipe right to keep · Trash messages cannot be deleted here"}
        </span>
        <button className="button secondary swipe-exit" onClick={onExit}>
          <X size={14} /> Exit swipe mode
        </button>
      </header>

      {error && (
        <div className="preview-bar error swipe-error">
          <span className="selectable">{error}</span>
        </div>
      )}

      <div className="swipe-stage">
        {done ? (
          <div className="swipe-done">
            <CheckCircle size={44} weight="fill" />
            <h3>All caught up</h3>
            <p>Kept {kept} {kept === 1 ? "email" : "emails"}, deleted {deleted} {deleted === 1 ? "email" : "emails"}.</p>
            <button className="button primary" onClick={onExit}>Back to the mailbox</button>
          </div>
        ) : (
          <div className="swipe-stack">
            {next && (
              <div className="swipe-card next" aria-hidden="true">
                <div className="swipe-next-peek">
                  <span>{next.from_name || next.from_address || "(no sender)"}</span>
                  <strong>{next.subject || "(no subject)"}</strong>
                </div>
              </div>
            )}
            <div
              ref={cardRef}
              className={`swipe-card current ${leaving ? "leaving" : ""}`}
              style={cardStyle}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerCancel}
            >
              <div className="swipe-badge delete" style={{ opacity: deleteAmount }}>
                <Trash size={18} /> Delete
              </div>
              <div className="swipe-badge keep" style={{ opacity: keepAmount }}>
                <Check size={18} /> Keep
              </div>
              {current && (
                <MessagePreview
                  folderId={folder.id}
                  message={current}
                  inTrash={!canDelete}
                  onOpened={() => changeSeen(current, true)}
                  onMarkUnread={() => changeSeen(current, false)}
                  onStar={(flagged) => changeStar(current, flagged)}
                  onReply={(mode) => onReply(current, mode)}
                  onDelete={() => canDelete && finish("left")}
                  frameOverlay={<div className="swipe-drag-surface" onWheel={scrollMessage} />}
                />
              )}
            </div>
          </div>
        )}
      </div>

      {undo && (
        <div className="swipe-undo" role="status">
          <span>Deleted “{undo.message.subject || "(no subject)"}”.</span>
          <button className="button secondary swipe-undo-button" onClick={() => void undoDelete()} disabled={undoBusy || leaving !== null}>
            <ArrowCounterClockwise size={14} /> {undoBusy ? "Restoring…" : "Undo"}
          </button>
        </div>
      )}

      {!done && (
        <footer className="swipe-actions">
          <div className="swipe-extra-actions">
            <button
              className="button secondary swipe-extra-button"
              onClick={() => setConfirmDeleteAll(true)}
              disabled={actionBusy || leaving !== null || senderCount === 0}
              title={`Delete all emails from ${senderLabel} in this folder`}
            >
              <Trash size={14} /> Delete all from sender{senderCount > 0 ? ` (${senderCount})` : ""}
            </button>
            <button
              className="button secondary swipe-extra-button"
              onClick={startBlockSender}
              disabled={actionBusy || leaving !== null || currentAddress === ""}
              title={currentAddress === "" ? "This email has no sender address" : `Block ${currentAddress}`}
            >
              <Prohibit size={14} /> Block Sender
            </button>
          </div>
          <button
            className="button swipe-action delete"
            onClick={() => finish("left")}
            disabled={!canDelete || leaving !== null}
            title={canDelete ? "Delete this message (Left arrow)" : "Messages in Trash cannot be deleted here"}
          >
            <ArrowLeft size={16} /> Delete
          </button>
          <button
            className="button swipe-action keep"
            onClick={() => finish("right")}
            disabled={leaving !== null}
            title="Keep this message (Right arrow)"
          >
            Keep <ArrowRight size={16} />
          </button>
        </footer>
      )}

      {confirmDeleteAll && current && (
        <ConfirmDialog
          title={`Delete all emails from ${senderLabel}?`}
          confirmLabel="Delete all"
          onConfirm={() => void deleteAllFromSender()}
          onCancel={() => setConfirmDeleteAll(false)}
        >
          {canDelete
            ? `This moves ${senderCount} ${senderCount === 1 ? "email" : "emails"} from this sender in ${folder.name} to the trash.`
            : `This deletes ${senderCount} ${senderCount === 1 ? "email" : "emails"} from this sender in the Trash for good. They cannot come back.`}
        </ConfirmDialog>
      )}
      {blocking && (
        <BlockDialog
          entry={blocking.entry}
          emailCount={blocking.count}
          inTrash={!canDelete}
          onConfirm={(deleteEmails) => void blockSender(deleteEmails)}
          onCancel={() => setBlocking(null)}
        />
      )}
    </section>
  );
}
