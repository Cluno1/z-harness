/** `read_image`: checks the model, fetches the image from a machine and stores it with the Session. */

import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentId, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

interface Size { readonly width: number; readonly height: number }

/** The executor's `read_image` reply. */
interface ImageReply {
  readonly text: string
  readonly image: Size & { readonly mediaType: ImageMediaType; readonly original: Size; readonly data: string }
}

interface MachineFileParameters {
  readonly machine: { readonly type: 'string'; readonly required: true; readonly enum: string[]; readonly description: string }
  readonly file_path: { readonly type: 'string'; readonly required: true; readonly description: string }
}

/** Refuse before transferring anything: a stored image is sent again with every later request of the Session. */
async function assertModelSeesImages(ctx: Context, exec: ToolExecution): Promise<void> {
  const route = exec.agent?.session.requestHeader()?.config
  const provider = route?.provider ?? exec.agent?.options.provider
  const model = route?.model ?? exec.agent?.options.model
  const llm = ctx.get('llm')
  if (provider === undefined || model === undefined || llm === undefined) {
    throw new HarnessError('cannot read an image: the current model could not be determined', 'MACHINE_IMAGE_NO_MODEL')
  }
  const { inputModalities } = await llm.resolveModelInfo(provider, model, exec.signal)
  if (inputModalities?.includes('image') !== true) {
    throw new HarnessError(`cannot read an image: model "${model}" does not accept images; tell the user to choose one that does`, 'MODEL_DOES_NOT_SUPPORT_IMAGES')
  }
}

/**
 * Register the tool.
 * @param ctx - registration scope; `attachments` and `llm` are looked up per call.
 * @param target - the parameters every file tool shares.
 * @param fetchImage - calls the executor and turns its failures into advice.
 */
export function registerReadImage(
  ctx: Context, target: MachineFileParameters,
  fetchImage: (args: { machine: string; file_path: string }, exec: ToolExecution) => Promise<ImageReply>,
): void {
  ctx.tools.register(defineTool({
    name: 'read_image',
    host: 'independent',
    description: 'Look at a PNG, JPEG, WebP or GIF file on a machine. A very large image is shown to you at reduced size; use crop to see details of one part.',
    parameters: {
      ...target,
      max_bytes: { type: 'integer', description: 'Largest image to transfer, in bytes, after crop and compress. Defaults to 10 MB; 0 for no limit.' },
      crop: {
        type: 'object',
        additionalProperties: false,
        description: 'Show only this part, in pixels of the original image.',
        properties: {
          x: { type: 'integer', required: true, description: 'Left edge.' },
          y: { type: 'integer', required: true, description: 'Top edge.' },
          width: { type: 'integer', required: true, description: 'Width.' },
          height: { type: 'integer', required: true, description: 'Height.' },
        },
      },
      compress: {
        type: 'object',
        additionalProperties: false,
        description: 'Shrink the image on the machine before the transfer. Omit it to get the original.',
        properties: {
          max_side: { type: 'integer', description: 'Longest side in pixels.' },
          quality: { type: 'integer', description: '1 to 100. Defaults to 80.' },
          format: { type: 'string', enum: ['jpeg', 'webp'], description: 'Defaults to jpeg, or webp for an image with an alpha channel.' },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          image: {
            type: 'object',
            required: true,
            additionalProperties: false,
            properties: {
              attachmentId: { type: 'string', required: true },
              mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
              bytes: { type: 'integer', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
            },
          },
        },
      },
      render: (_args, { text, image }) => [
        { type: 'text' as const, text },
        { type: 'image' as const, attachment: { ...image, attachmentId: brandString<AttachmentId>(image.attachmentId) } satisfies ImageAttachmentRef },
      ],
    },
    async execute(args, exec) {
      const attachments = ctx.get('attachments')
      if (attachments === undefined) throw new HarnessError('cannot read an image: this hub stores no attachments', 'MACHINE_IMAGE_NO_STORE')
      await assertModelSeesImages(ctx, exec)
      const { text, image } = await fetchImage(args, exec)
      const { attachmentId, mediaType, bytes, width, height } = await attachments.saveImage({
        data: Buffer.from(image.data, 'base64'), mediaType: image.mediaType, name: basename(args.file_path),
      })
      const reduced = width === image.width && height === image.height
        ? ''
        : `. Shown to you at ${width}x${height}; crop uses pixels of the original ${image.original.width}x${image.original.height}`
      return { text: `${args.machine}:${args.file_path}: ${text}${reduced}`, image: { attachmentId, mediaType, bytes, width, height } }
    },
  }))
}
