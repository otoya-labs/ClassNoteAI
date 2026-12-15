import type { AIMsg } from './useAIHistory';

/** A model's source number identifies a passage, not a verification of its claims. */
export default function AISources({ message }: { message: AIMsg }) {
    if (message.streaming || (!message.retrievalNote && !message.citations?.length)) return null;
    return (
        <div style={{ marginTop: 6, fontSize: 12, color: 'var(--h18-text-mid)' }}>
            {message.retrievalNote && <div>{message.retrievalNote}</div>}
            {!message.failed && message.citations?.map(({ number, label, excerpt }) => {
                const title = '[來源 ' + number + '] ' + label;
                return excerpt ? (
                    <details key={number}>
                        <summary title={title} style={{ cursor: 'pointer', color: 'var(--h18-accent)' }}>
                            {title}
                        </summary>
                        <div style={{ padding: '4px 0 4px 12px' }}>{excerpt}</div>
                    </details>
                ) : <div key={number} title={title}>{title}</div>;
            })}
        </div>
    );
}
