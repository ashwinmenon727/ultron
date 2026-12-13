import React from 'react';
import { ShieldAlert, X } from 'lucide-react';

export default function ApprovalModal({
  item,
  pendingCount = 0,
  busy = false,
  onApprove,
  onDeny,
  onDismiss
}) {
  if (!item) return null;

  return (
    <div className="museum-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="approval-modal-title">
      <div className="museum-modal">
        <div className="museum-modal-head">
          <div className="museum-modal-kicker">
            <ShieldAlert size={14} />
            <span>
              {item.kind === 'COMMAND_CONFIRM'
                ? 'RISKY ACTION CONFIRMATION'
                : `OPERATOR APPROVAL REQUIRED (${pendingCount} PENDING)`}
            </span>
          </div>
          {onDismiss && (
            <button type="button" className="museum-icon-btn" onClick={onDismiss} aria-label="Close approval dialog">
              <X size={15} />
            </button>
          )}
        </div>

        <h2 id="approval-modal-title" className="museum-modal-title">
          {item.title}
        </h2>

        <p className="museum-modal-detail">{item.detail}</p>

        {item.source && (
          <div className="museum-modal-meta">
            <span>SOURCE: {item.source}</span>
            {item.createdAt && <span>{new Date(item.createdAt).toLocaleTimeString()}</span>}
          </div>
        )}

        <div className="museum-modal-actions">
          <button
            type="button"
            className="museum-btn-deny"
            disabled={busy}
            onClick={() => onDeny(item)}
          >
            DENY
          </button>
          <button
            type="button"
            className="museum-btn-approve"
            disabled={busy}
            onClick={() => onApprove(item)}
          >
            APPROVE
          </button>
        </div>
      </div>
    </div>
  );
}
