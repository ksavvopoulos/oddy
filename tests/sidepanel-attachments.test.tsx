// @vitest-environment happy-dom
import { StrictMode, createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../entrypoints/sidepanel/App';
import { sendExtensionMessage } from '../lib/messages';
import { DEFAULT_SETTINGS, getSettings } from '../lib/storage';
import { getAvailableSkills } from '../lib/skills';
import { saveConversation } from '../lib/conversations';
import type { DataverseContext, ExtensionMessage, LlmResponse, MessageResult } from '../lib/types';
import { recordProposal } from './fixtures/proposals';
import type { ChatAttachment } from '../lib/attachments';

vi.mock('../lib/messages', async (original) => ({
  ...(await original<typeof import('../lib/messages')>()),
  sendExtensionMessage: vi.fn()
}));
vi.mock('../lib/storage', async (original) => ({
  ...(await original<typeof import('../lib/storage')>()),
  getSettings: vi.fn()
}));
vi.mock('../lib/skills', async (original) => ({
  ...(await original<typeof import('../lib/skills')>()),
  getAvailableSkills: vi.fn()
}));
vi.mock('../lib/conversations', async (original) => ({
  ...(await original<typeof import('../lib/conversations')>()),
  saveConversation: vi.fn()
}));

function event<T extends (...args: any[]) => void>() {
  const listeners = new Set<T>();
  return {
    addListener: vi.fn((listener: T) => {
      listeners.add(listener);
    }),
    removeListener: vi.fn((listener: T) => {
      listeners.delete(listener);
    }),
    fire: (...args: Parameters<T>) => {
      for (const listener of listeners) listener(...args);
    },
    listeners
  };
}
const source: DataverseContext = {
  isDataverse: true,
  source: 'url',
  origin: recordProposal.environmentOrigin,
  environmentName: 'contoso',
  tableLogicalName: 'contact',
  recordName: 'Contact record',
  fields: [{ logicalName: 'fullname', label: 'Name', value: 'PRIVATE_RECORD_VALUE' }],
  capturedAt: 'now'
};
let activated: ReturnType<typeof event<(info: chrome.tabs.OnActivatedInfo) => void>>;
let updated: ReturnType<
  typeof event<(tabId: number, info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void>
>;
let focused: ReturnType<typeof event<(windowId: number) => void>>;
let current: DataverseContext;
let chat: () => Promise<MessageResult<LlmResponse>>;
let readContext: () => Promise<MessageResult<DataverseContext>>;

beforeEach(() => {
  vi.resetAllMocks();
  activated = event();
  updated = event();
  focused = event();
  vi.stubGlobal('chrome', {
    runtime: { onMessage: event() },
    storage: { onChanged: event() },
    tabs: { onActivated: activated, onUpdated: updated },
    windows: { getCurrent: vi.fn().mockResolvedValue({ id: 7 }), onFocusChanged: focused }
  });
  vi.mocked(getSettings).mockResolvedValue({
    ...DEFAULT_SETTINGS,
    azureOpenAI: {
      ...DEFAULT_SETTINGS.azureOpenAI,
      endpoint: 'https://test.openai.azure.com',
      apiKey: 'test',
      deployment: 'test'
    }
  });
  vi.mocked(getAvailableSkills).mockResolvedValue([]);
  vi.mocked(saveConversation).mockResolvedValue(undefined);
  current = source;
  readContext = async () => ({ ok: true, data: current });
  chat = async () => ({ ok: true, data: { content: 'Looked at it.' } });
  vi.mocked(sendExtensionMessage).mockImplementation(async (message) => {
    if (message.type === 'GET_ACTIVE_CONTEXT') return readContext();
    if (message.type === 'LLM_CHAT') return chat();
    throw new Error(`Unexpected message: ${message.type}`);
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const start = async () => {
  render(createElement(StrictMode, null, createElement(App)));
  await screen.findByRole('heading', { name: 'Contact record' });
};
const submit = (text: string) => {
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: text } });
  fireEvent.submit(input.closest('form')!);
};
const chats = () =>
  vi
    .mocked(sendExtensionMessage)
    .mock.calls.map(([message]) => message)
    .filter(
      (message): message is Extract<ExtensionMessage, { type: 'LLM_CHAT' }> =>
        message.type === 'LLM_CHAT'
    );

const png = (name: string) => new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' });
const paste = (files: File[], data: Record<string, string> = {}) =>
  fireEvent.paste(screen.getByRole('textbox'), {
    clipboardData: { files, getData: (type: string) => data[type] || '' }
  });
const lastChatAttachments = (): ChatAttachment[] =>
  chats().at(-1)?.payload.messages.at(-1)?.attachments || [];

describe('composer attachments', () => {
  it('keeps both files when two pastes complete concurrently', async () => {
    await start();
    paste([png('first.png')]);
    paste([png('second.png')]);
    await screen.findByTitle('Remove first.png');
    await screen.findByTitle('Remove second.png');
    submit('What do these show?');
    await waitFor(() => expect(chats()).toHaveLength(1));
    expect(lastChatAttachments().map((attachment) => attachment.name)).toEqual([
      'first.png',
      'second.png'
    ]);
  });

  it('treats an Office paste with text as text, not an image attachment', async () => {
    await start();
    const event = paste([png('image.png')], { 'text/plain': 'A1\tB1', 'text/html': '<table>' });
    expect(event).toBe(true);
    await act(async () => undefined);
    expect(screen.queryByTitle('Remove image.png')).toBeNull();
  });

  it('shows attachment limits without clearing unrelated panel errors', async () => {
    chat = async () => ({ ok: false, error: 'Model unavailable.' });
    await start();
    submit('Hello');
    expect(await screen.findByText('Model unavailable.')).toBeTruthy();
    paste(Array.from({ length: 6 }, (_, i) => png(`p${i}.png`)));
    expect(await screen.findByText('Attach at most 5 files per message.')).toBeTruthy();
    expect(screen.getByText('Model unavailable.')).toBeTruthy();
    fireEvent.click(screen.getByTitle('Remove p0.png'));
    await waitFor(() =>
      expect(screen.queryByText('Attach at most 5 files per message.')).toBeNull()
    );
    expect(screen.getByText('Model unavailable.')).toBeTruthy();
  });

  it('disables Send until pasted files finish reading', async () => {
    await start();
    let finish!: () => void;
    const slow = png('slow.png');
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const read = slow.arrayBuffer.bind(slow);
    slow.arrayBuffer = () => gate.then(read);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'With file' } });
    paste([slow]);
    const send = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
    await waitFor(() => expect(send.disabled).toBe(true));
    expect(screen.getByText('Reading files…')).toBeTruthy();
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    expect(chats()).toHaveLength(0);
    await act(async () => finish());
    await screen.findByTitle('Remove slow.png');
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    await waitFor(() => expect(chats()).toHaveLength(1));
    expect(lastChatAttachments().map((attachment) => attachment.name)).toEqual(['slow.png']);
  });

  it('releases file contents from turns outside the resend window', async () => {
    await start();
    paste([png('old.png')]);
    await screen.findByTitle('Remove old.png');
    submit('First');
    await waitFor(() => expect(chats()).toHaveLength(1));
    for (const [index, text] of ['Second', 'Third', 'Fourth'].entries()) {
      await screen.findAllByText('Looked at it.');
      submit(text);
      await waitFor(() => expect(chats()).toHaveLength(index + 2));
    }
    const sentHistory = chats().at(-1)!.payload.messages;
    const old = sentHistory.find((message) => message.attachments?.length)!;
    expect(old.attachments![0]!.name).toBe('old.png');
    expect(old.attachments![0]!.dataUrl).toBeUndefined();
  });
});
