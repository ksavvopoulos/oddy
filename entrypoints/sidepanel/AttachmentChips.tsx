import { formatAttachmentSize, type ChatAttachment } from '../../lib/attachments';

export function AttachmentChips({
  attachments,
  onRemove
}: {
  attachments: readonly ChatAttachment[];
  onRemove?: (id: string) => void;
}) {
  return (
    <ul className="attachment-chips">
      {attachments.map((attachment) => (
        <li key={attachment.id} title={attachment.name}>
          {attachment.kind === 'image' && attachment.dataUrl ? (
            <img src={attachment.dataUrl} alt="" />
          ) : (
            <span className="attachment-icon" aria-hidden="true">
              {attachment.kind === 'image' ? '🖼' : attachment.kind === 'pdf' ? 'PDF' : 'TXT'}
            </span>
          )}
          <span className="attachment-name">{attachment.name}</span>
          <small>{formatAttachmentSize(attachment.size)}</small>
          {onRemove && (
            <button
              type="button"
              title={`Remove ${attachment.name}`}
              aria-label={`Remove ${attachment.name}`}
              onClick={() => onRemove(attachment.id)}
            >
              ×
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}
