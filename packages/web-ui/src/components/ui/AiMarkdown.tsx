import remarkGfm from 'remark-gfm';
import Markdown, {type Components} from 'react-markdown';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';

/*
 * Renders Markdown produced by an AI provider. The model output is treated as
 * untrusted: raw HTML is dropped, only http(s) and mailto links survive and
 * open in the external browser, and images are reduced to their alt text so a
 * response cannot load remote content.
 */
const SAFE_URL_PROTOCOL = /^(https?|mailto):/i;

function safeUrl(url: string): string {
    return SAFE_URL_PROTOCOL.test(url.trim()) ? url : '';
}

export function AiMarkdown({text}: {text: string}) {
    const platform = usePlatformCapabilities();
    const components: Components = {
        table: ({children}) => (
            <div className="my-2 overflow-x-auto">
                <table className="border-collapse text-left text-sm">{children}</table>
            </div>
        ),
        th: ({children}) => (
            <th className="border border-default px-2 py-1 font-semibold">{children}</th>
        ),
        td: ({children}) => <td className="border border-default px-2 py-1">{children}</td>,
        p: ({children}) => <p className="my-1.5 whitespace-pre-line">{children}</p>,
        h1: ({children}) => (
            <h4 className="mt-3 mb-1 text-sm font-semibold text-primary">{children}</h4>
        ),
        h2: ({children}) => (
            <h4 className="mt-3 mb-1 text-sm font-semibold text-primary">{children}</h4>
        ),
        h3: ({children}) => (
            <h4 className="mt-3 mb-1 text-sm font-semibold text-primary">{children}</h4>
        ),
        h4: ({children}) => (
            <h4 className="mt-3 mb-1 text-sm font-semibold text-primary">{children}</h4>
        ),
        h5: ({children}) => (
            <h4 className="mt-3 mb-1 text-sm font-semibold text-primary">{children}</h4>
        ),
        h6: ({children}) => (
            <h4 className="mt-3 mb-1 text-sm font-semibold text-primary">{children}</h4>
        ),
        ul: ({children}) => <ul className="my-1.5 list-disc pl-5 space-y-1">{children}</ul>,
        ol: ({start, children}) => (
            <ol start={start} className="my-1.5 list-decimal pl-5 space-y-1">
                {children}
            </ol>
        ),
        strong: ({children}) => <strong className="font-semibold text-primary">{children}</strong>,
        em: ({children}) => <em className="italic">{children}</em>,
        blockquote: ({children}) => (
            <blockquote className="my-1.5 border-l-2 border-default pl-3 text-muted">
                {children}
            </blockquote>
        ),
        pre: ({children}) => (
            <pre className="my-2 overflow-x-auto rounded bg-elevated px-3 py-2 font-mono text-xs text-primary whitespace-pre">
                {children}
            </pre>
        ),
        code: ({className, children}) =>
            className ? (
                <code className={className}>{children}</code>
            ) : (
                <code className="px-1 py-0.5 rounded bg-elevated text-primary font-mono text-xs">
                    {children}
                </code>
            ),
        img: ({alt}) => (alt ? <span className="text-muted">[{alt}]</span> : null),
        a: ({href, children}) =>
            href ? (
                <a
                    href={href}
                    onClick={(e) => {
                        e.preventDefault();
                        void platform.openExternalUrl(href);
                    }}
                    className="text-accent underline underline-offset-2 cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                >
                    {children}
                </a>
            ) : (
                <span>{children}</span>
            ),
    };

    return (
        <Markdown
            remarkPlugins={[remarkGfm]}
            skipHtml
            urlTransform={safeUrl}
            components={components}
        >
            {text}
        </Markdown>
    );
}
