import { z } from "zod";
import { sentFilesSchema, sentPicturesSchema } from "./attachments.ts";
import { cardNotesSchema } from "./cardNotes.ts";

/**
 * What a past card draws under its dimmed buttons from what the card's field
 * sent with the closing choice besides its words (`choice-attachments`): the
 * notes as a sent reply draws them, and the pictures by name.
 */
export const pastCarriedSchema = z.strictObject({
  notes: cardNotesSchema.optional(),
  pictures: z.array(z.string().max(120)).optional(),
  /** The same pictures, each read with `inf:pictures:sent`, when the captain made the choice. */
  sent: sentPicturesSchema.optional(),
  /** The text files it sent, by name and size, never their previews (docs/composer.md, "Files you sent"). */
  files: sentFilesSchema.optional(),
});
