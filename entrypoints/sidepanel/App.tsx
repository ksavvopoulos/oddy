import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClipboardEvent, DragEvent, FormEvent } from 'react';
import { version } from '../../package.json';
import { TranscriptMessage } from './TranscriptMessage';
import { BulkWorkspace } from './BulkWorkspace';
import { AttachmentChips } from './AttachmentChips';
import {
  ATTACHMENT_ACCEPT,
  MAX_ATTACHMENTS,
  mergeAttachments,
  readAttachments,
  releaseStaleAttachments,
  type ChatAttachment
} from '../../lib/attachments';
import type { BulkJobSummary } from '../../lib/bulk/contracts';
import {
  clearConversations,
  deleteConversation,
  getConversation,
  listConversations,
  saveConversation,
  type ConversationSummary,
  type StoredConversation
} from '../../lib/conversations';
import {
  conversationMessages,
  restoreConversation,
  transcriptForStorage,
  type StoredTranscriptItem as TranscriptItem,
  type ConversationRequestContext
} from '../../lib/conversation-model';
import {
  approvalContinuationPrompt,
  createContinuationGuard,
  decideApprovalContinuation,
  type ApprovalContinuation
} from '../../lib/approval-continuation';
import { errorMessage, sendExtensionMessage } from '../../lib/messages';
import { buildChatMessages, contextAsText, filterContextFields } from '../../lib/prompts';
import { getAvailableSkills, SKILLS_KEY, validateSkillRunInputs } from '../../lib/skills';
import { getSettings, isAzureOpenAIConfigured, SETTINGS_KEY } from '../../lib/storage';
import type {
  DataverseContext,
  ExtensionMessage,
  ExtensionSettings,
  LlmResponse,
  NavigationProgress,
  OddySkill,
  OddySkillRun
} from '../../lib/types';

import { useApprovals } from './useApprovals';

export function App() {
  const [settings, setSettings] = useState<ExtensionSettings>();
  const [context, setContext] = useState<DataverseContext>();
  const [selectedFields, setSelectedFields] = useState<Set<string>>(new Set());
  const [includeContext, setIncludeContext] = useState(true);
  const [allowSkillManagement, setAllowSkillManagement] = useState(false);
  const [question, setQuestion] = useState('');
  // Attachments and their own error live in one state value so a functional update can
  // merge concurrent reads and report limits without touching unrelated panel errors.
  const [composerFiles, setComposerFiles] = useState<{
    attachments: ChatAttachment[];
    error?: string;
  }>({ attachments: [] });
  const attachments = composerFiles.attachments;
  // Number of file reads in flight; Send waits for them so a file never lands on a later message.
  const [readingFiles, setReadingFiles] = useState(0);
  const clearAttachments = () => setComposerFiles({ attachments: [] });
  const [dragActive, setDragActive] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [transcript, setTranscript] = useState<TranscriptItem[]>([]);
  const [loadingContext, setLoadingContext] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [pendingContinuation, setPendingContinuation] = useState<ApprovalContinuation>();
  const [claimContinuation] = useState(createContinuationGuard);
  const [navigationProgress, setNavigationProgress] = useState<NavigationProgress>();
  const [skills, setSkills] = useState<OddySkill[]>([]);
  const [activeSkill, setActiveSkill] = useState<OddySkill>();
  const [skillInputValues, setSkillInputValues] = useState<Record<string, string>>({});
  const [conversationId, setConversationId] = useState<string>(() => crypto.randomUUID());
  const [conversationCreatedAt, setConversationCreatedAt] = useState(() =>
    new Date().toISOString()
  );
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [conversationHistory, setConversationHistory] = useState<ConversationSummary[]>([]);
  const activeRequestId = useRef<string | undefined>(undefined);
  const deletedConversationIds = useRef<Set<string>>(new Set());
  const contextLoadId = useRef(0);
  const panelWindowId = useRef<number | undefined>(undefined);
  const conversationContext = useRef<
    Pick<DataverseContext, 'origin' | 'environmentName' | 'tableLogicalName'>
  >({});

  const loadSettings = useCallback(async () => {
    const loaded = await getSettings();
    setSettings(loaded);
    setIncludeContext(loaded.privacy.includeRecordContextByDefault);
    setAllowSkillManagement(loaded.skills.allowModelManagementByDefault);
    return loaded;
  }, []);

  const loadSkills = useCallback(async () => {
    const loaded = await getAvailableSkills();
    setSkills(loaded);
    setActiveSkill((current) =>
      current ? loaded.find((skill) => skill.id === current.id) : undefined
    );
  }, []);

  const loadConversationHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      setConversationHistory(await listConversations());
    } catch (historyError) {
      setError(errorMessage(historyError));
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const startNewConversation = useCallback(() => {
    setTranscript([]);
    conversationContext.current = {};
    setPendingContinuation(undefined);
    setMutationApprovals({});
    setFlowChangeApprovals({});
    setSchemaChangeApprovals({});
    setFormChangeApprovals({});
    setListMembershipApprovals({});
    setSkillChangeApprovals({});
    setBulkJobApprovals({});
    setQuestion('');
    clearAttachments();
    setActiveSkill(undefined);
    setSkillInputValues({});
    setConversationId(crypto.randomUUID());
    setConversationCreatedAt(new Date().toISOString());
    setHistoryOpen(false);
    setError(undefined);
  }, []);

  const loadStoredConversation = useCallback(async (id: string) => {
    setHistoryLoading(true);
    try {
      const stored = await getConversation(id);
      if (!stored) throw new Error('The selected conversation no longer exists.');
      const restored = restoreConversation(stored);
      conversationContext.current = {
        origin: stored.environmentOrigin,
        environmentName: stored.environmentName,
        tableLogicalName: stored.tableLogicalName
      };
      setPendingContinuation(undefined);
      setTranscript(restored.transcript);
      setMutationApprovals(restored.mutationApprovals);
      setFlowChangeApprovals(restored.flowChangeApprovals || {});
      setSchemaChangeApprovals(restored.schemaChangeApprovals || {});
      setFormChangeApprovals(restored.formChangeApprovals || {});
      setListMembershipApprovals(restored.listMembershipApprovals);
      setSkillChangeApprovals(restored.skillChangeApprovals);
      setBulkJobApprovals(restored.bulkJobApprovals || {});
      setConversationId(stored.id);
      setConversationCreatedAt(stored.createdAt);
      setQuestion('');
      clearAttachments();
      setActiveSkill(undefined);
      setSkillInputValues({});
      setHistoryOpen(false);
      setError(undefined);
    } catch (historyError) {
      setError(errorMessage(historyError));
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const loadContext = useCallback(async (knownSettings?: ExtensionSettings) => {
    const loadId = ++contextLoadId.current;
    setLoadingContext(true);
    // Never leave the previous tab's data/tools active while the next context is loading.
    setContext(undefined);
    setSelectedFields(new Set());
    try {
      const window = await chrome.windows.getCurrent();
      panelWindowId.current = window.id;
      const [result, currentSettings] = await Promise.all([
        sendExtensionMessage<DataverseContext>({
          type: 'GET_ACTIVE_CONTEXT',
          payload: { windowId: window.id }
        }),
        knownSettings || getSettings()
      ]);
      if (loadId !== contextLoadId.current) return;
      if (!result.ok || !result.data)
        throw new Error(result.error || 'Could not inspect the active tab.');
      setContext(result.data);
      const fields = filterContextFields(result.data, currentSettings.privacy.excludedFields);
      setSelectedFields(new Set(fields.map((field) => field.logicalName)));
      setError(undefined);
    } catch (loadError) {
      if (loadId === contextLoadId.current) setError(errorMessage(loadError));
    } finally {
      if (loadId === contextLoadId.current) setLoadingContext(false);
    }
  }, []);

  const approvals = useApprovals({
    conversationId,
    transcript,
    setTranscript,
    loadContext,
    loadSkills,
    blocked: sending || historyLoading,
    allowDataverseWrites: includeContext && !loadingContext && Boolean(context?.isDataverse),
    allowBulkWrites: includeContext && !loadingContext && Boolean(context?.isDataverse),
    onBusinessApproved: setPendingContinuation
  });
  const {
    mutationApprovals,
    setMutationApprovals,
    flowChangeApprovals,
    setFlowChangeApprovals,
    schemaChangeApprovals,
    setSchemaChangeApprovals,
    formChangeApprovals,
    setFormChangeApprovals,
    listMembershipApprovals,
    setListMembershipApprovals,
    skillChangeApprovals,
    setSkillChangeApprovals,
    bulkJobApprovals,
    setBulkJobApprovals,
    registerResponse,
    approving
  } = approvals;
  const busy = sending || approving;

  useEffect(() => {
    let active = true;
    void loadSettings().then((loaded) => {
      if (active) void loadContext(loaded);
    });
    void loadSkills();

    const messageListener = (message: ExtensionMessage) => {
      if (message.type === 'CONTEXT_CHANGED') void loadContext();
      if (
        message.type === 'NAVIGATION_STATUS' &&
        message.payload.requestId === activeRequestId.current
      ) {
        setNavigationProgress(message.payload);
      }
    };
    const storageListener = (changes: Record<string, chrome.storage.StorageChange>) => {
      if (SETTINGS_KEY in changes) void loadSettings();
      if (SKILLS_KEY in changes) void loadSkills();
    };

    const tabActivated = (info: chrome.tabs.OnActivatedInfo) => {
      if (info.windowId === panelWindowId.current) void loadContext();
    };
    const tabUpdated = (_tabId: number, info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
      if (tab.active && tab.windowId === panelWindowId.current && (info.url || info.status))
        void loadContext();
    };
    const windowFocused = (windowId: number) => {
      if (windowId === panelWindowId.current) void loadContext();
    };
    chrome.runtime.onMessage.addListener(messageListener);
    chrome.storage.onChanged.addListener(storageListener);
    chrome.tabs.onActivated.addListener(tabActivated);
    chrome.tabs.onUpdated.addListener(tabUpdated);
    chrome.windows.onFocusChanged.addListener(windowFocused);
    return () => {
      active = false;
      ++contextLoadId.current;
      chrome.runtime.onMessage.removeListener(messageListener);
      chrome.storage.onChanged.removeListener(storageListener);
      chrome.tabs.onActivated.removeListener(tabActivated);
      chrome.tabs.onUpdated.removeListener(tabUpdated);
      chrome.windows.onFocusChanged.removeListener(windowFocused);
    };
  }, [loadContext, loadSettings, loadSkills]);

  useEffect(() => {
    if (!settings?.conversationHistory.enabled || transcript.length === 0) return;
    const timeout = globalThis.setTimeout(() => {
      if (deletedConversationIds.current.has(conversationId)) return;
      const firstUserMessage = transcript.find((item) => item.role === 'user')?.content.trim();
      const title = (firstUserMessage || 'Oddy conversation').split('\n')[0]!.slice(0, 90);
      const conversation: StoredConversation = {
        id: conversationId,
        title,
        createdAt: conversationCreatedAt,
        updatedAt: new Date().toISOString(),
        environmentName: conversationContext.current.environmentName,
        environmentOrigin: conversationContext.current.origin,
        tableLogicalName: conversationContext.current.tableLogicalName,
        transcript: transcriptForStorage(transcript),
        mutationApprovals,
        flowChangeApprovals,
        schemaChangeApprovals,
        formChangeApprovals,
        listMembershipApprovals,
        skillChangeApprovals,
        bulkJobApprovals
      };
      void saveConversation(conversation, {
        maxConversations: settings.conversationHistory.maxConversations,
        retentionDays: settings.conversationHistory.retentionDays
      })
        .then(() => {
          if (deletedConversationIds.current.has(conversationId)) {
            void deleteConversation(conversationId);
            return;
          }
          if (historyOpen) void loadConversationHistory();
        })
        .catch((historyError) => setError(errorMessage(historyError)));
    }, 350);
    return () => globalThis.clearTimeout(timeout);
  }, [
    context?.environmentName,
    context?.origin,
    context?.tableLogicalName,
    conversationCreatedAt,
    conversationId,
    historyOpen,
    loadConversationHistory,
    listMembershipApprovals,
    mutationApprovals,
    flowChangeApprovals,
    schemaChangeApprovals,
    formChangeApprovals,
    settings,
    skillChangeApprovals,
    bulkJobApprovals,
    transcript
  ]);

  const availableFields = useMemo(
    () =>
      context && settings ? filterContextFields(context, settings.privacy.excludedFields) : [],
    [context, settings]
  );

  const fieldsToSend = useMemo(
    () => availableFields.filter((field) => selectedFields.has(field.logicalName)),
    [availableFields, selectedFields]
  );

  const configured = settings ? isAzureOpenAIConfigured(settings) : false;

  const toggleField = (logicalName: string) => {
    setSelectedFields((current) => {
      const next = new Set(current);
      if (next.has(logicalName)) next.delete(logicalName);
      else next.add(logicalName);
      return next;
    });
  };

  const sendPrompt = async (
    prompt: string,
    skillRun?: OddySkillRun,
    continuationRequest?: ConversationRequestContext,
    promptAttachments: ChatAttachment[] = []
  ) => {
    if (!prompt || !settings || busy || activeRequestId.current) return;
    skillRun = continuationRequest?.skillRun || skillRun;
    if (!configured) {
      setError('Configure Azure OpenAI before sending a request.');
      return;
    }
    if (skillRun && (!includeContext || !context?.isDataverse)) {
      setError('Enable Dataverse tools on an active Dataverse page before running a skill.');
      return;
    }

    const requestId = crypto.randomUUID();
    activeRequestId.current = requestId;
    setNavigationProgress(undefined);
    setSending(true);
    setError(undefined);
    const requestContext: ConversationRequestContext = continuationRequest || {
      requestId,
      prompt,
      environmentOrigin: context?.isDataverse ? context.origin : undefined,
      allowDataverseTools: includeContext && !loadingContext && Boolean(context?.isDataverse),
      allowSkillTools: !skillRun && allowSkillManagement,
      skillRun,
      skillToolLimit: skillRun
        ? skills.find((skill) => skill.id === skillRun.skillId)?.allowedTools
        : undefined
    };
    if (!continuationRequest) {
      if (context?.isDataverse)
        conversationContext.current = {
          origin: context.origin,
          environmentName: context.environmentName,
          tableLogicalName: context.tableLogicalName
        };
      const userItem: TranscriptItem = {
        id: crypto.randomUUID(),
        role: 'user',
        content: prompt,
        ...(promptAttachments.length ? { attachments: promptAttachments } : {}),
        requestContext
      };
      setTranscript((current) => releaseStaleAttachments([...current, userItem]));
    }

    try {
      const suppliedContext =
        requestContext.allowDataverseTools && context?.isDataverse ? context : undefined;
      const history = conversationMessages(transcript);
      const messages = buildChatMessages(
        settings.azureOpenAI.systemPrompt,
        prompt,
        suppliedContext,
        suppliedContext ? fieldsToSend : [],
        history,
        promptAttachments
      );
      const result = await sendExtensionMessage<LlmResponse>({
        type: 'LLM_CHAT',
        payload: {
          messages,
          allowDataverseTools: requestContext.allowDataverseTools,
          allowSkillTools: requestContext.allowSkillTools,
          requestId,
          skillRun,
          expectedOrigin: continuationRequest?.environmentOrigin || suppliedContext?.origin,
          skillToolLimit: requestContext.skillToolLimit
        }
      });
      if (!result.ok || !result.data)
        throw new Error(result.error || 'The model returned no response.');
      registerResponse(result.data);
      setTranscript((current) => [
        ...current,
        {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: result.data!.content,
          toolsUsed: result.data!.toolsUsed,
          pendingMutations: result.data!.pendingMutations,
          pendingFlowChanges: result.data!.pendingFlowChanges,
          pendingSchemaChanges: result.data!.pendingSchemaChanges,
          pendingFormChanges: result.data!.pendingFormChanges,
          pendingListMemberships: result.data!.pendingListMemberships,
          pendingSkillChanges: result.data!.pendingSkillChanges,
          pendingBulkJobs: result.data!.pendingBulkJobs,
          requestContext
        }
      ]);
      if (skillRun) {
        setActiveSkill(undefined);
        setSkillInputValues({});
      }
    } catch (requestError) {
      setError(
        continuationRequest
          ? `The approved change succeeded, but Oddy could not continue: ${errorMessage(requestError)}. Ask Oddy to continue; do not recreate the saved record.`
          : errorMessage(requestError)
      );
    } finally {
      activeRequestId.current = undefined;
      setNavigationProgress(undefined);
      setSending(false);
    }
  };

  useEffect(() => {
    if (!pendingContinuation || sending || approving || loadingContext) return;
    const decision = decideApprovalContinuation(pendingContinuation, {
      conversationId,
      transcript,
      environmentOrigin: context?.origin,
      allowDataverseTools: includeContext,
      allowSkillTools: allowSkillManagement,
      mutationApprovals,
      flowChangeApprovals,
      schemaChangeApprovals,
      formChangeApprovals,
      listMembershipApprovals,
      skillChangeApprovals,
      bulkJobApprovals
    });
    if (decision.action === 'wait') return;
    setPendingContinuation(undefined);
    if (decision.action === 'resume' && claimContinuation(pendingContinuation)) {
      void sendPrompt(approvalContinuationPrompt(pendingContinuation), undefined, decision.request);
    }
  }, [
    pendingContinuation,
    sending,
    approving,
    loadingContext,
    conversationId,
    transcript,
    context?.origin,
    includeContext,
    allowSkillManagement,
    mutationApprovals,
    flowChangeApprovals,
    schemaChangeApprovals,
    formChangeApprovals,
    listMembershipApprovals,
    skillChangeApprovals,
    bulkJobApprovals,
    claimContinuation,
    sendPrompt
  ]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const prompt =
      question.trim() || (attachments.length ? 'Please review the attached file(s).' : '');
    if (!prompt || !settings || busy || readingFiles > 0) return;
    if (!configured) {
      setError('Configure Azure OpenAI before sending a request.');
      return;
    }
    const sent = attachments;
    setQuestion('');
    clearAttachments();
    void sendPrompt(prompt, undefined, undefined, sent);
  };

  const attachFiles = async (files: File[]) => {
    if (files.length === 0) return;
    // Read first, then merge into the latest selection: concurrent pastes/drops and chip
    // removals during a read are preserved, and limits are re-checked against current state.
    setReadingFiles((count) => count + 1);
    const read = await readAttachments(files).finally(() => setReadingFiles((count) => count - 1));
    setComposerFiles((current) => {
      const merged = mergeAttachments(current.attachments, read.attachments);
      const errors = [...new Set([...read.errors, ...merged.errors])];
      return { attachments: merged.attachments, error: errors.join(' ') || undefined };
    });
  };

  const removeAttachment = (id: string) =>
    setComposerFiles((current) => ({
      attachments: current.attachments.filter((attachment) => attachment.id !== id),
      error: undefined
    }));

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (files.length === 0) return;
    // Office apps put a rendered image of copied cells/text next to the text itself;
    // a paste with text is a text paste, so let the browser handle it normally.
    if (event.clipboardData.getData('text/plain').trim()) return;
    event.preventDefault();
    if (sending) return;
    void attachFiles(files);
  };

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    setDragActive(false);
    if (sending) return;
    void attachFiles(Array.from(event.dataTransfer.files));
  };

  const selectSkill = (skill: OddySkill) => {
    setActiveSkill(skill);
    setSkillInputValues(
      Object.fromEntries(
        skill.inputs.map((input) => [
          input.id,
          input.type === 'select' ? input.options?.[0] || '' : ''
        ])
      )
    );
    setError(undefined);
  };

  const runActiveSkill = () => {
    if (!activeSkill) return;
    const errors = validateSkillRunInputs(activeSkill, skillInputValues);
    if (errors.length) {
      setError(errors.join(' '));
      return;
    }
    const inputSummary = activeSkill.inputs
      .map((input) => `${input.label}: ${skillInputValues[input.id] || 'Not provided'}`)
      .join('\n');
    void sendPrompt(`Run skill: ${activeSkill.name}\n${inputSummary}`, {
      skillId: activeSkill.id,
      inputValues: skillInputValues
    });
  };

  const removeStoredConversation = async (id: string) => {
    deletedConversationIds.current.add(id);
    try {
      await deleteConversation(id);
      if (id === conversationId) startNewConversation();
      else await loadConversationHistory();
    } catch (historyError) {
      deletedConversationIds.current.delete(id);
      setError(errorMessage(historyError));
    }
  };

  const removeAllStoredConversations = async () => {
    if (!globalThis.confirm('Delete all locally stored Oddy conversations?')) return;
    for (const conversation of conversationHistory) {
      deletedConversationIds.current.add(conversation.id);
    }
    if (transcript.length > 0) deletedConversationIds.current.add(conversationId);
    try {
      await clearConversations();
      setConversationHistory([]);
      startNewConversation();
    } catch (historyError) {
      setError(errorMessage(historyError));
    }
  };

  return (
    <main className="panel-shell">
      <header className="topbar">
        <div className="brand">
          <img className="brand-mark" src="/icons/oddy.svg" alt="" aria-hidden="true" />
          <div>
            <strong>Oddy</strong>
            <span>Dataverse Raven</span>
          </div>
        </div>
        <div className="topbar-actions">
          <button
            type="button"
            className="icon-button"
            title="Conversation history"
            disabled={busy}
            onClick={() => {
              const nextOpen = !historyOpen;
              setHistoryOpen(nextOpen);
              if (nextOpen) void loadConversationHistory();
            }}
          >
            ◷
          </button>
          {transcript.length > 0 && (
            <button
              type="button"
              className="icon-button"
              title="Start a new conversation"
              disabled={busy}
              onClick={startNewConversation}
            >
              ＋
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            title="Open settings"
            onClick={() => void sendExtensionMessage({ type: 'OPEN_OPTIONS' })}
          >
            ⚙
          </button>
        </div>
      </header>

      {historyOpen && (
        <section className="history-drawer">
          <div className="history-heading">
            <div>
              <p className="eyebrow">Local history</p>
              <strong>Past conversations</strong>
            </div>
            {conversationHistory.length > 0 && (
              <button
                type="button"
                className="history-clear"
                disabled={busy}
                onClick={() => void removeAllStoredConversations()}
              >
                Clear all
              </button>
            )}
          </div>

          {!settings?.conversationHistory.enabled && (
            <div className="history-notice">
              History saving is disabled. Existing local conversations remain available until
              deleted.
              <button
                type="button"
                onClick={() => void sendExtensionMessage({ type: 'OPEN_OPTIONS' })}
              >
                Open settings
              </button>
            </div>
          )}

          {historyLoading ? (
            <p className="history-empty">Loading history…</p>
          ) : conversationHistory.length === 0 ? (
            <p className="history-empty">No saved conversations.</p>
          ) : (
            <div className="history-list">
              {conversationHistory.map((conversation) => (
                <article
                  key={conversation.id}
                  className={conversation.id === conversationId ? 'current' : undefined}
                >
                  <button
                    type="button"
                    className="history-open"
                    disabled={busy}
                    onClick={() => void loadStoredConversation(conversation.id)}
                  >
                    <strong>{conversation.title}</strong>
                    <span>
                      {new Date(conversation.updatedAt).toLocaleString()} ·{' '}
                      {conversation.messageCount} messages
                    </span>
                    {(conversation.environmentName || conversation.tableLogicalName) && (
                      <small>
                        {[conversation.environmentName, conversation.tableLogicalName]
                          .filter(Boolean)
                          .join(' · ')}
                      </small>
                    )}
                  </button>
                  <button
                    type="button"
                    className="history-delete"
                    title={`Delete ${conversation.title}`}
                    disabled={busy}
                    onClick={() => void removeStoredConversation(conversation.id)}
                  >
                    ×
                  </button>
                </article>
              ))}
            </div>
          )}
        </section>
      )}

      {!configured && (
        <section className="setup-banner">
          <div>
            <strong>Connect Azure OpenAI</strong>
            <p>Add an endpoint, deployment, and API key to start using AI actions.</p>
          </div>
          <button type="button" onClick={() => void sendExtensionMessage({ type: 'OPEN_OPTIONS' })}>
            Configure
          </button>
        </section>
      )}

      <section className="context-card">
        <div className="context-heading">
          <div>
            <p className="eyebrow">Active context</p>
            <h1>
              {loadingContext
                ? 'Inspecting page…'
                : context?.isDataverse
                  ? context.recordName || context.tableLogicalName || 'Dataverse page'
                  : context?.pageType === 'power-automate'
                    ? 'Power Automate'
                    : 'No Dataverse page detected'}
            </h1>
          </div>
          <button
            type="button"
            className="icon-button subtle"
            title="Refresh context"
            disabled={loadingContext}
            onClick={() => void loadContext(settings)}
          >
            ↻
          </button>
        </div>

        {context?.isDataverse && (
          <div className="context-meta">
            {context.tableLogicalName && <span>{context.tableLogicalName}</span>}
            {context.formName && <span>{context.formName}</span>}
            {context.environmentName && <span>{context.environmentName}</span>}
            {context.currentUser?.localDate && (
              <span
                title={
                  context.currentUser.timeZoneDisplayName ||
                  context.currentUser.timeZoneStandardName ||
                  'Current Dataverse user time'
                }
              >
                User date: {context.currentUser.localDate}
                {context.currentUser.timeZoneStandardName &&
                  ` · ${context.currentUser.timeZoneStandardName}`}
              </span>
            )}
            <span>
              {context.source === 'webApi'
                ? 'Dataverse Web API'
                : context.source === 'xrm'
                  ? 'Form context'
                  : 'URL context'}
            </span>
          </div>
        )}

        {context?.warning && <p className="context-warning">{context.warning}</p>}
      </section>

      <BulkWorkspace
        busy={busy || historyLoading}
        enabled={includeContext && Boolean(context?.isDataverse)}
        onPreview={(job: BulkJobSummary) => {
          const response: LlmResponse = {
            content:
              job.status === 'pending'
                ? `Prepared a fresh remaining-work preview for ${job.total} rows. Review the frozen scope and approve separately. Previously completed rows are excluded.`
                : 'Reconciliation found no remaining changes to apply.',
            pendingBulkJobs: job.status === 'pending' ? [job] : undefined
          };
          registerResponse(response);
          setTranscript((items) => [
            ...items,
            { id: crypto.randomUUID(), role: 'assistant', ...response }
          ]);
        }}
      />

      <section className="skill-section">
        <div className="skill-section-heading">
          <p className="section-label">Skills</p>
          <button type="button" onClick={() => void sendExtensionMessage({ type: 'OPEN_OPTIONS' })}>
            Manage
          </button>
        </div>
        <div className="skill-grid">
          {skills.map((skill) => (
            <button
              key={skill.id}
              type="button"
              disabled={busy}
              className={activeSkill?.id === skill.id ? 'active' : undefined}
              onClick={() => selectSkill(skill)}
            >
              <strong>{skill.name}</strong>
              <span>{skill.description}</span>
              <small>{skill.source === 'built-in' ? 'Built in' : 'Custom'}</small>
            </button>
          ))}
        </div>

        {activeSkill && (
          <section className="skill-runner">
            <div className="skill-runner-heading">
              <div>
                <strong>{activeSkill.name}</strong>
                <span>
                  {activeSkill.steps.length} workflow steps · {activeSkill.allowedTools.length}{' '}
                  allowed tools
                </span>
              </div>
              <button
                type="button"
                className="skill-close"
                title="Close skill"
                onClick={() => {
                  setActiveSkill(undefined);
                  setSkillInputValues({});
                }}
              >
                ×
              </button>
            </div>

            <div className="skill-inputs">
              {activeSkill.inputs.map((input) => (
                <label key={input.id}>
                  <span>
                    {input.label}
                    {input.required ? ' *' : ''}
                  </span>
                  {input.type === 'select' ? (
                    <select
                      value={skillInputValues[input.id] || ''}
                      onChange={(event) =>
                        setSkillInputValues((current) => ({
                          ...current,
                          [input.id]: event.target.value
                        }))
                      }
                    >
                      {(input.options || []).map((option) => (
                        <option key={option} value={option}>
                          {option}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type={input.type}
                      value={skillInputValues[input.id] || ''}
                      onChange={(event) =>
                        setSkillInputValues((current) => ({
                          ...current,
                          [input.id]: event.target.value
                        }))
                      }
                    />
                  )}
                </label>
              ))}
            </div>

            <div className="skill-runner-actions">
              <small>
                Runs only the tools allowed by this skill. Record writes still require approval.
              </small>
              <button
                type="button"
                disabled={busy || !configured || !includeContext || !context?.isDataverse}
                onClick={runActiveSkill}
              >
                {sending ? 'Running…' : 'Run skill'}
              </button>
            </div>
          </section>
        )}
      </section>

      {transcript.length > 0 && (
        <section className="transcript" aria-live="polite">
          {transcript.map((item) => (
            <TranscriptMessage key={item.id} item={item} approvals={approvals} />
          ))}
          {sending && (
            <article className="message assistant pending">
              <span>Oddy</span>
              <div
                className={
                  navigationProgress ? `navigation-progress ${navigationProgress.stage}` : undefined
                }
              >
                {navigationProgress ? (
                  <>
                    <strong>{navigationProgress.label}</strong>
                    {navigationProgress.detail && <small>{navigationProgress.detail}</small>}
                  </>
                ) : (
                  <>
                    Thinking<span className="dots">…</span>
                  </>
                )}
              </div>
            </article>
          )}
        </section>
      )}

      <form
        className={dragActive ? 'composer drag-active' : 'composer'}
        onSubmit={handleSubmit}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = sending ? 'none' : 'copy';
          setDragActive(!sending);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null))
            setDragActive(false);
        }}
        onDrop={handleDrop}
      >
        <label htmlFor="question">Ask about Dataverse</label>
        <textarea
          id="question"
          rows={4}
          placeholder="Ask Oddy… Enter to send, Shift+Enter for a new line."
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          onPaste={handlePaste}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />

        {attachments.length > 0 && (
          <AttachmentChips attachments={attachments} onRemove={removeAttachment} />
        )}
        {composerFiles.error && <div className="error-box">{composerFiles.error}</div>}
        {attachments.length > 0 && (
          <small className="tool-consent">
            Attached files are sent to your Azure OpenAI deployment with this prompt and recent
            follow-ups. File contents are not saved to conversation history.
          </small>
        )}

        <label className="context-toggle">
          <input
            type="checkbox"
            checked={includeContext}
            disabled={!context?.isDataverse}
            onChange={(event) => setIncludeContext(event.target.checked)}
          />
          <span>Include record context and allow Dataverse tools</span>
        </label>
        {includeContext && context?.isDataverse && (
          <small className="tool-consent">
            Dataverse primitives may run queries, inspect cloud flows, manage the AI Result personal
            view, inspect table definitions and solutions, prepare record, cloud-flow, schema, or
            form changes for your approval, and navigate the active tab. Business-record,
            flow-definition, schema, and form writes only run after you approve the preview. Table
            publishing requires a separate approval and publishes all pending customizations for
            that table. Bulk jobs temporarily store full selected rows locally for checkpointing;
            row previews stay local and only compact job metadata/counts go to the model.
          </small>
        )}

        <label className="context-toggle">
          <input
            type="checkbox"
            checked={allowSkillManagement}
            onChange={(event) => setAllowSkillManagement(event.target.checked)}
          />
          <span>Allow Oddy to inspect and propose custom skill changes</span>
        </label>
        {allowSkillManagement && (
          <small className="tool-consent">
            Oddy can read custom skills and prepare create, update, or delete previews. Local skill
            storage changes only after you approve the preview.
          </small>
        )}

        {includeContext && context?.isDataverse && (
          <details className="data-preview">
            <summary>
              {fieldsToSend.length} of {availableFields.length} fields will be sent
            </summary>
            {availableFields.length > 0 && (
              <div className="field-picker">
                {availableFields.map((field) => (
                  <label key={field.logicalName} title={field.logicalName}>
                    <input
                      type="checkbox"
                      checked={selectedFields.has(field.logicalName)}
                      onChange={() => toggleField(field.logicalName)}
                    />
                    <span>{field.label}</span>
                    <code>{field.logicalName}</code>
                  </label>
                ))}
              </div>
            )}
            <pre>{contextAsText(context, fieldsToSend)}</pre>
          </details>
        )}

        {error && <div className="error-box">{error}</div>}

        <div className="composer-footer">
          <div className="composer-attach">
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              accept={ATTACHMENT_ACCEPT}
              aria-label="Attach files"
              onChange={(event) => {
                const files = Array.from(event.target.files || []);
                event.target.value = '';
                void attachFiles(files);
              }}
            />
            <button
              type="button"
              className="attach-button"
              title="Attach images or files (or paste / drop them)"
              disabled={sending || attachments.length >= MAX_ATTACHMENTS}
              onClick={() => fileInput.current?.click()}
            >
              📎 Attach
            </button>
            <span>
              {readingFiles > 0 ? 'Reading files…' : 'Enter to send · paste or drop files'}
            </span>
          </div>
          <button
            type="submit"
            disabled={
              (!question.trim() && attachments.length === 0) ||
              sending ||
              readingFiles > 0 ||
              !configured
            }
          >
            {sending ? 'Sending…' : 'Send'}
          </button>
        </div>
      </form>

      <footer className="privacy-footer">
        Oddy {version} · Review the data preview before sending record information.
        {settings?.conversationHistory.enabled &&
          ' Conversation history is saved locally in this Chrome profile.'}
      </footer>
    </main>
  );
}
