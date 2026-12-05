import { useMemo, useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { matchesQuery } from '../../lib/search';
import type { AppView } from '../../App';

interface GraphNode {
  id: string;
  label: string;
  kind: 'document' | 'note';
  x: number;
  y: number;
  refId: string;
}

interface GraphEdge {
  from: string;
  to: string;
  kind: 'note-of' | 'shared-author';
}

interface Props {
  onNavigate?: (v: AppView) => void;
}

/**
 * Documents are placed on an outer ring, with each document's notes on a
 * small satellite ring around it. A deterministic radial layout is used
 * rather than a force simulation: the structure here is genuinely
 * hierarchical (notes belong to a document), so clustering shows that more
 * legibly than springs would, and it stays stable between renders instead
 * of re-animating every time the data changes.
 */
function buildGraph(
  documents: { id: string; title: string; author: string }[],
  notes: { id: string; docId: string; content: string; sourceText: string }[],
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  if (documents.length === 0 && notes.length === 0) return { nodes, edges };

  const orphanNotes = notes.filter(n => !documents.some(d => d.id === n.docId));
  const clusters = [
    ...documents.map(d => ({ doc: d, notes: notes.filter(n => n.docId === d.id) })),
    ...(orphanNotes.length ? [{ doc: null, notes: orphanNotes }] : []),
  ];

  const cx = 50;
  const cy = 50;
  // A lone cluster sits in the middle; several spread onto a ring.
  const ringRadius = clusters.length === 1 ? 0 : 30;

  clusters.forEach((cluster, i) => {
    const angle = (i / clusters.length) * Math.PI * 2 - Math.PI / 2;
    const dx = cx + Math.cos(angle) * ringRadius;
    const dy = cy + Math.sin(angle) * ringRadius;

    const parentId = cluster.doc ? `doc:${cluster.doc.id}` : 'doc:__unlinked__';
    nodes.push({
      id: parentId,
      label: cluster.doc ? cluster.doc.title : 'Unlinked notes',
      kind: 'document',
      x: dx,
      y: dy,
      refId: cluster.doc?.id ?? '',
    });

    const satelliteRadius = Math.min(14, 6 + cluster.notes.length * 1.2);
    cluster.notes.forEach((n, j) => {
      const a = (j / Math.max(1, cluster.notes.length)) * Math.PI * 2;
      const label = (n.content || n.sourceText || 'Note').trim().slice(0, 28);
      const noteId = `note:${n.id}`;
      nodes.push({
        id: noteId,
        label: label + (label.length >= 28 ? '…' : ''),
        kind: 'note',
        // Clamped so satellites can't drift outside the viewport.
        x: Math.max(4, Math.min(96, dx + Math.cos(a) * satelliteRadius)),
        y: Math.max(6, Math.min(94, dy + Math.sin(a) * satelliteRadius)),
        refId: n.id,
      });
      edges.push({ from: parentId, to: noteId, kind: 'note-of' });
    });
  });

  // Documents by the same first author are related in a way the
  // note hierarchy doesn't capture, so link those too.
  for (let i = 0; i < documents.length; i++) {
    for (let j = i + 1; j < documents.length; j++) {
      const a = documents[i].author?.trim().toLowerCase();
      const b = documents[j].author?.trim().toLowerCase();
      if (a && a !== 'unknown' && a === b) {
        edges.push({ from: `doc:${documents[i].id}`, to: `doc:${documents[j].id}`, kind: 'shared-author' });
      }
    }
  }

  return { nodes, edges };
}

export function KnowledgeGraphView({ onNavigate }: Props) {
  const { documents, notes, searchQuery, setActiveDocument } = useAppStore();
  const [activeNode, setActiveNode] = useState<string | null>(null);
  const [zoom, setZoom] = useState(100);

  const filteredDocs = useMemo(
    () => documents.filter(d => matchesQuery(searchQuery, d.title, d.author)),
    [documents, searchQuery],
  );
  const filteredNotes = useMemo(
    () => notes.filter(n => matchesQuery(searchQuery, n.content, n.sourceText,
      documents.find(d => d.id === n.docId)?.title)),
    [notes, documents, searchQuery],
  );

  const { nodes, edges } = useMemo(
    () => buildGraph(filteredDocs, filteredNotes),
    [filteredDocs, filteredNotes],
  );

  const nodeById = useMemo(() => new Map(nodes.map(n => [n.id, n])), [nodes]);
  const selected = activeNode ? nodeById.get(activeNode) : undefined;

  if (nodes.length === 0) {
    const filteredOut = documents.length > 0 || notes.length > 0;
    return (
      <div className="canvas-content" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <div className="empty-state" style={{ maxWidth: 400 }}>
          <span className="material-symbols-outlined" style={{ fontSize: 48, marginBottom: 16 }}>
            {filteredOut ? 'search_off' : 'account_tree'}
          </span>
          <div className="empty-state-title">{filteredOut ? 'Nothing matches' : 'Graph is empty'}</div>
          <div className="empty-state-desc">
            {filteredOut
              ? `No documents or notes match "${searchQuery}"`
              : 'As you highlight documents and write notes, Papyr will automatically map the conceptual links here.'}
          </div>
        </div>
      </div>
    );
  }

  const openSelected = () => {
    if (!selected) return;
    if (selected.kind === 'document' && selected.refId) {
      const doc = documents.find(d => d.id === selected.refId);
      if (doc) {
        setActiveDocument(doc);
        onNavigate?.('library');
      }
    } else if (selected.kind === 'note') {
      onNavigate?.('notes');
    }
  };

  return (
    <div className="graph-view" style={{ position: 'relative', overflow: 'hidden' }}>
      <div
        style={{
          position: 'absolute', inset: 0,
          transform: `scale(${zoom / 100})`,
          transformOrigin: 'center center',
          transition: 'transform 0.12s',
        }}
      >
        <svg className="graph-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
          {edges.map((e, i) => {
            const a = nodeById.get(e.from);
            const b = nodeById.get(e.to);
            if (!a || !b) return null;
            const touchesActive = activeNode === e.from || activeNode === e.to;
            return (
              <line
                key={i}
                x1={a.x} y1={a.y} x2={b.x} y2={b.y}
                stroke={touchesActive ? 'var(--primary)' : 'rgba(140,150,170,0.45)'}
                strokeWidth={touchesActive ? 0.5 : 0.25}
                strokeDasharray={e.kind === 'shared-author' ? '1 1' : undefined}
                vectorEffect="non-scaling-stroke"
              />
            );
          })}
        </svg>

        {nodes.map(node => {
          const isActive = activeNode === node.id;
          const isDoc = node.kind === 'document';
          return (
            <div
              key={node.id}
              className={`graph-node ${isActive ? 'active' : ''}`}
              title={node.label}
              style={{
                left: `${node.x}%`,
                top: `${node.y}%`,
                position: 'absolute',
                transform: 'translate(-50%, -50%)',
                cursor: 'pointer',
                maxWidth: isDoc ? 170 : 130,
                fontWeight: isDoc ? 700 : 500,
                fontSize: isDoc ? 12 : 11,
                padding: isDoc ? '6px 12px' : '4px 9px',
                borderRadius: 'var(--r-full)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                background: isActive
                  ? 'var(--primary)'
                  : isDoc ? 'var(--surface-container-high)' : 'var(--surface-container-low)',
                color: isActive ? 'var(--on-primary)' : 'var(--on-surface)',
                border: isDoc ? '1.5px solid var(--outline-variant)' : 'var(--ghost-border)',
                boxShadow: isActive ? 'var(--shadow-md)' : 'var(--shadow-xs)',
              }}
              onClick={() => setActiveNode(isActive ? null : node.id)}
              onDoubleClick={openSelected}
            >
              {node.label}
            </div>
          );
        })}
      </div>

      {selected && (
        <div
          style={{
            position: 'absolute', left: 16, bottom: 16, maxWidth: 320, zIndex: 5,
            background: 'var(--surface-container-lowest)', border: 'var(--ghost-border)',
            borderRadius: 'var(--r-lg)', padding: '12px 14px', boxShadow: 'var(--shadow-md)',
          }}
        >
          <div style={{ fontSize: 10, letterSpacing: '0.6px', textTransform: 'uppercase', color: 'var(--secondary)', marginBottom: 4 }}>
            {selected.kind === 'document' ? 'Document' : 'Note'}
          </div>
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8, lineHeight: 1.4 }}>{selected.label}</div>
          <button className="small-btn primary-btn" onClick={openSelected}>
            Open in {selected.kind === 'document' ? 'Library' : 'Notes'}
          </button>
        </div>
      )}

      <div className="graph-controls">
        <button className="graph-ctrl-btn" title="Zoom in" onClick={() => setZoom(z => Math.min(200, z + 10))}>+</button>
        <button className="graph-ctrl-btn" title="Zoom out" onClick={() => setZoom(z => Math.max(40, z - 10))}>−</button>
        <button className="graph-ctrl-btn" title="Reset zoom" onClick={() => { setZoom(100); setActiveNode(null); }}>
          <span className="material-symbols-outlined" style={{ fontSize: 16 }}>fit_screen</span>
        </button>
      </div>

      <div style={{
        position: 'absolute', right: 16, top: 16, fontSize: 11,
        color: 'var(--secondary)', fontFamily: 'var(--font-label)', textAlign: 'right',
      }}>
        {filteredDocs.length} document{filteredDocs.length === 1 ? '' : 's'} · {filteredNotes.length} note{filteredNotes.length === 1 ? '' : 's'}
        <div style={{ color: 'var(--secondary)', marginTop: 2 }}>{zoom}% · double-click a node to open</div>
      </div>
    </div>
  );
}
