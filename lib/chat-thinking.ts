export interface ChatContentParts {
  text: string;
  thinking: string;
  thinkingDone: boolean;
}

// Reasoning tag names shared with lib/title.ts so both strip the same set.
export const REASONING_TAG_NAMES = ['think', 'thinking', 'analysis'] as const;

const EMPTY_CHAT_CONTENT: ChatContentParts = {
  text: '',
  thinking: '',
  thinkingDone: true,
};

function normalizeThinkingText(value: string) {
  return value
    .replace(/^\s+|\s+$/g, '')
    .replace(/\n{3,}/g, '\n\n');
}

export function splitThinkTaggedContent(value: string): ChatContentParts {
  if (!value) return EMPTY_CHAT_CONTENT;

  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const tagRe = new RegExp(`<(/?)(${REASONING_TAG_NAMES.join('|')})\\b[^>]*>`, 'gi');
  let cursor = 0;
  let activeTag: string | null = null;
  let sawThinking = false;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(value)) !== null) {
    const segment = value.slice(cursor, match.index);
    if (activeTag) thinkingParts.push(segment);
    else textParts.push(segment);

    const fullTag = match[0];
    const isClosing = match[1] === '/';
    const tagName = match[2].toLowerCase();
    const isSelfClosing = !isClosing && /\/\s*>$/.test(fullTag);

    if (isSelfClosing) {
      // Ignore empty self-closing markers like `<think/>`.
    } else if (isClosing) {
      if (activeTag === tagName) activeTag = null;
      else if (activeTag) thinkingParts.push(fullTag);
    } else if (!activeTag) {
      sawThinking = true;
      activeTag = tagName;
    } else {
      // Nested reasoning tag inside an open block stays inside thinking.
      thinkingParts.push(fullTag);
    }
    cursor = match.index + match[0].length;
  }

  const tail = value.slice(cursor);
  if (activeTag) thinkingParts.push(tail);
  else textParts.push(tail);

  if (!sawThinking) {
    return {
      text: textParts.join(''),
      thinking: '',
      thinkingDone: true,
    };
  }

  return {
    text: textParts.join('').replace(/^\s+/, ''),
    thinking: normalizeThinkingText(thinkingParts.join('')),
    thinkingDone: !activeTag,
  };
}

export function composeChatContentParts(
  text: string,
  thinking = '',
  thinkingDone = true,
): ChatContentParts {
  const tagged = splitThinkTaggedContent(text);
  const combinedThinking = [thinking, tagged.thinking]
    .map(normalizeThinkingText)
    .filter(Boolean)
    .join('\n\n');

  return {
    text: tagged.text,
    thinking: combinedThinking,
    thinkingDone: combinedThinking ? thinkingDone && tagged.thinkingDone : true,
  };
}
