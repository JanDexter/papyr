import { useAppStore } from '../store/useAppStore';

/**
 * Sync status indicator displayed in the app's status bar.
 * Shows a colored dot + label reflecting the current collaboration state:
 *   - Connected: green dot + "Synced"
 *   - Syncing: amber dot + "Syncing..."
 *   - Disconnected: red dot + "Offline (N pending)"
 *   - Connecting: amber dot + "Connecting..."
 */
export function SyncStatusIndicator() {
  const collabWorkspaceId = useAppStore(s => s.collabWorkspaceId);
  const collabStatus = useAppStore(s => s.collabStatus);
  const collabPendingCount = useAppStore(s => s.collabPendingCount);

  // Don't render anything if no workspace is joined
  if (!collabWorkspaceId) return null;

  let color: string;
  let label: string;

  switch (collabStatus) {
    case 'connected':
      color = '#4caf50'; // green
      label = 'Synced';
      break;
    case 'syncing':
      color = '#ff9800'; // amber
      label = 'Syncing…';
      break;
    case 'connecting':
      color = '#ff9800'; // amber
      label = 'Connecting…';
      break;
    case 'disconnected':
      color = '#f44336'; // red
      label = collabPendingCount > 0 ? `Offline (${collabPendingCount} pending)` : 'Offline';
      break;
    case 'error':
      color = '#f44336'; // red
      label = collabPendingCount > 0 ? `Offline (${collabPendingCount} pending)` : 'Reconnecting…';
      break;
    default:
      color = '#9e9e9e';
      label = 'Unknown';
  }

  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
      }}
      title={`Workspace sync: ${collabStatus}`}
    >
      <span
        style={{
          width: 7,
          height: 7,
          borderRadius: '50%',
          backgroundColor: color,
          flexShrink: 0,
        }}
      />
      <span>{label}</span>
    </span>
  );
}
