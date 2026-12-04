import type { ChatFullInfo, ReactionTypeEmoji } from '@grammyjs/types';
import type { RegisteredTool, ToolOutcome } from '../../agent/loop/types.js';
import { replyCapability } from '../../core/policy/doors.js';
import { type TelegramApiLike, TelegramError } from './api.js';

type Emoji = ReactionTypeEmoji['emoji'];
type Target = { chatId: number; messageId: number };

// Bot API ReactionTypeEmoji. An omitted available_reactions allows every standard emoji.
const STANDARD_EMOJI = [
  '👍',
  '👎',
  '❤',
  '🔥',
  '🥰',
  '👏',
  '😁',
  '🤔',
  '🤯',
  '😱',
  '🤬',
  '😢',
  '🎉',
  '🤩',
  '🤮',
  '💩',
  '🙏',
  '👌',
  '🕊',
  '🤡',
  '🥱',
  '🥴',
  '😍',
  '🐳',
  '❤‍🔥',
  '🌚',
  '🌭',
  '💯',
  '🤣',
  '⚡',
  '🍌',
  '🏆',
  '💔',
  '🤨',
  '😐',
  '🍓',
  '🍾',
  '💋',
  '🖕',
  '😈',
  '😴',
  '😭',
  '🤓',
  '👻',
  '👨‍💻',
  '👀',
  '🎃',
  '🙈',
  '😇',
  '😨',
  '🤝',
  '✍',
  '🤗',
  '🫡',
  '🎅',
  '🎄',
  '☃',
  '💅',
  '🤪',
  '🗿',
  '🆒',
  '💘',
  '🙉',
  '🦄',
  '😘',
  '💊',
  '🙊',
  '😎',
  '👾',
  '🤷‍♂',
  '🤷',
  '🤷‍♀',
  '😡',
] as const satisfies readonly Emoji[];
const standardEmoji: ReadonlySet<string> = new Set(STANDARD_EMOJI);

type ReactionOutcome =
  | { status: 'available'; emoji: readonly Emoji[] }
  | { status: 'sent' }
  | {
      status:
        | 'invalid_arguments'
        | 'wrong_message'
        | 'reaction_not_allowed'
        | 'reaction_unavailable'
        | 'telegram_rejected'
        | 'delivery_unconfirmed';
    };

function outcome(result: ReactionOutcome): ToolOutcome {
  return {
    content: JSON.stringify(result),
    tier: 0,
    isError: result.status !== 'sent' && result.status !== 'available',
  };
}

function allowedEmoji(chat: ChatFullInfo, chatId: number): readonly Emoji[] | undefined {
  if (chat?.id !== chatId || chat.type !== 'private') return undefined;
  if (chat.available_reactions === undefined) return STANDARD_EMOJI;
  if (!Array.isArray(chat.available_reactions)) return undefined;
  return chat.available_reactions.flatMap((reaction) =>
    reaction?.type === 'emoji' && standardEmoji.has(reaction.emoji) ? [reaction.emoji] : [],
  );
}

export function telegramReactionTool(
  api: TelegramApiLike,
  target: Target,
  authorized: () => boolean,
): RegisteredTool | undefined {
  const setReaction = api.setMessageReaction?.bind(api);
  if (setReaction === undefined) return undefined;
  return {
    capability: replyCapability.id,
    throwTier: 0,
    spec: {
      name: 'react',
      description:
        "Set one optional Telegram emoji reaction on the message that started this turn. Omit emoji to list this chat's available standard reactions. The turn continues after the tool returns.",
      inputSchema: {
        type: 'object',
        properties: {
          emoji: { type: 'string', description: 'One standard Telegram reaction emoji.' },
          message_id: {
            type: 'integer',
            minimum: 1,
            description: 'ID of the originating message. Defaults to that message.',
          },
        },
        additionalProperties: false,
      },
    },
    handler: async (input, { signal }) => {
      if (signal?.aborted || !authorized()) return outcome({ status: 'reaction_unavailable' });
      if (input === null || typeof input !== 'object' || Array.isArray(input))
        return outcome({ status: 'invalid_arguments' });
      const args = input as Record<string, unknown>;
      if (
        Object.keys(args).some((key) => key !== 'emoji' && key !== 'message_id') ||
        (args.emoji !== undefined && typeof args.emoji !== 'string') ||
        (args.message_id !== undefined && !Number.isSafeInteger(args.message_id))
      )
        return outcome({ status: 'invalid_arguments' });
      if (args.message_id !== undefined && args.message_id !== target.messageId)
        return outcome({ status: 'wrong_message' });

      const chat = await api
        .call<ChatFullInfo>('getChat', { chat_id: target.chatId }, 0, signal)
        .catch(() => undefined);
      if (chat === undefined || signal?.aborted || !authorized())
        return outcome({ status: 'reaction_unavailable' });
      const emoji = allowedEmoji(chat, target.chatId);
      if (emoji === undefined) return outcome({ status: 'reaction_unavailable' });
      if (args.emoji === undefined) return outcome({ status: 'available', emoji });
      const chosen = emoji.find((candidate) => candidate === args.emoji);
      if (chosen === undefined) return outcome({ status: 'reaction_not_allowed' });

      try {
        const sent = await setReaction(target.chatId, target.messageId, chosen, signal);
        return outcome({ status: sent === true ? 'sent' : 'delivery_unconfirmed' });
      } catch (error) {
        if (!(error instanceof TelegramError) || error.status === 0)
          return outcome({ status: 'delivery_unconfirmed' });
        if (error.status === 404 || error.status === 405)
          return outcome({ status: 'reaction_unavailable' });
        return outcome({ status: 'telegram_rejected' });
      }
    },
  };
}
