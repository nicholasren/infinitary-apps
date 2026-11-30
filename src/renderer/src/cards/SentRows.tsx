import {
  fileSizeWords,
  type SentFile,
  type SentPictureOwner,
  type SentPictureRead,
  type SentPictures,
} from "@shared/attachments";
import * as m from "@shared/i18n/messages.generated";
import { useEffect, useRef, useState } from "react";
import { PictureViewer, type ViewerPicture } from "../design/cards/PictureViewer";
import "./sentRows.css";

/**
 * What the captain sent beside their words (docs/composer.md, "Pictures you
 * sent" and "Files you sent"): each picture small, read once it comes into
 * view and opened large in the picture viewer, and each text file as a row
 * with its name and size, never the preview its reader got. One primitive
 * for the conversation, a card's thread, a past card and the Crewmate tab.
 */

/** Each picture's read, kept for the window's life: the same picture is read once. */
const reads = new Map<string, Promise<SentPictureRead | null>>();

function readPicture(owner: SentPictureOwner, number: number): Promise<SentPictureRead | null> {
  const key = `${owner.kind}\n${owner.id}\n${number}`;
  let read = reads.get(key);
  if (!read) {
    // A refused read draws as a copy that is gone, never as an error.
    read = window.infinitary.conversation.sentPicture(owner, number).catch(() => null);
    reads.set(key, read);
  }
  return read;
}

/** Whether `element` is in view yet; a window without the observer reads at once. */
function useSeen(element: React.RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const target = element.current;
    if (seen || !target) return;
    if (typeof IntersectionObserver === "undefined") {
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [element, seen]);
  return seen;
}

type Shown = { state: "reading" } | { state: "ready"; src: string } | { state: "gone" };

export function SentPictureRow({ sent }: { sent: SentPictures }) {
  const row = useRef<HTMLDivElement>(null);
  const seen = useSeen(row);
  const [shown, setShown] = useState<Shown[]>(() =>
    sent.pictures.map(() => ({ state: "reading" })),
  );
  const [open, setOpen] = useState<number | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const { owner, pictures } = sent;

  useEffect(() => {
    if (!seen) return;
    let live = true;
    pictures.forEach((_, index) => {
      void readPicture(owner, index + 1).then((read) => {
        if (!live) return;
        setShown((now) =>
          now.map((was, at) =>
            at !== index
              ? was
              : read?.state === "ready"
                ? { state: "ready", src: `data:${read.mimeType};base64,${read.data}` }
                : { state: "gone" },
          ),
        );
      });
    });
    return () => {
      live = false;
    };
  }, [seen, owner, pictures]);

  // The viewer pages the pictures whose copies are there, in the order sent.
  const ready = shown.flatMap((one, index) =>
    one.state === "ready" ? [{ index, src: one.src }] : [],
  );
  const viewerPictures: ViewerPicture[] = ready.map(({ index, src }) => ({
    src,
    alt: nameOf(pictures[index]?.name),
    width: 0,
    height: 0,
  }));

  return (
    <div ref={row} className="fm-sent-pictures" data-sent-pictures="">
      {pictures.map((picture, index) => {
        const one = shown[index] ?? { state: "reading" };
        const name = nameOf(picture.name);
        if (one.state === "gone") {
          return (
            <div
              key={picture.id}
              className="fm-sent-gone"
              data-sent-picture-gone=""
              role="img"
              aria-label={`${name}. ${m.sentPictureGone()}`}
            >
              <span className="fm-sent-gone-name">{name}</span>
              <span className="fm-sent-gone-words">{m.sentPictureGone()}</span>
            </div>
          );
        }
        return (
          <button
            key={picture.id}
            type="button"
            className="fm-sent-picture"
            data-sent-picture={index + 1}
            aria-label={name}
            disabled={one.state !== "ready"}
            onClick={(event) => {
              opener.current = event.currentTarget;
              setOpen(ready.findIndex((entry) => entry.index === index));
            }}
          >
            {one.state === "ready" ? <img src={one.src} alt="" /> : null}
          </button>
        );
      })}
      {open !== null && open >= 0 && viewerPictures.length > 0 && (
        <PictureViewer
          title={m.sentPicturesViewerTitle()}
          pictures={viewerPictures}
          index={open}
          onClose={() => {
            setOpen(null);
            opener.current?.focus();
          }}
        />
      )}
    </div>
  );
}

function nameOf(name: string | undefined): string {
  return name?.trim() || m.sentPictureUnnamed();
}

export function SentFileRow({ files }: { files: readonly SentFile[] }) {
  return (
    <div className="fm-sent-files" data-sent-files="">
      {files.map((file, index) => {
        const name = file.pasted ? m.sentFilePasted() : file.name;
        return (
          <div
            // The same name may come twice; a line's files never reorder.
            // biome-ignore lint/suspicious/noArrayIndexKey: files keep their order
            key={index}
            className="fm-sent-file"
            data-sent-file={index + 1}
          >
            <span className="fm-sent-file-mark" aria-hidden="true" />
            <span className="fm-sent-file-words">
              <span className="fm-sent-file-name">{name}</span>
              <span className="fm-sent-file-size">{fileSizeWords(file.bytes)}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** Both rows under a captain's words, when they sent anything beside them. */
export function SentRows({
  sent,
  files,
}: {
  sent?: SentPictures | undefined;
  files?: readonly SentFile[] | undefined;
}) {
  if (!sent && !files?.length) return null;
  return (
    <>
      {sent && <SentPictureRow sent={sent} />}
      {files?.length ? <SentFileRow files={files} /> : null}
    </>
  );
}
