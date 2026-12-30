import { Check, Copy, Download } from "lucide-react";
import { useState } from "react";
import { Button, ModalDialog } from "../ui/primitives";

export interface CodeExportModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  code: string;
  filename: string;
  onSaveFile: (code: string, filename: string) => void;
}

export function CodeExportModal({
  open,
  onOpenChange,
  title,
  code,
  filename,
  onSaveFile,
}: CodeExportModalProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description="Copy this diagram definition or save it to a file."
      className="max-w-3xl"
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-end gap-2">
          <Button variant="outline" size="xs" onClick={() => void handleCopy()}>
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-success" />
                Copied
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Copy
              </>
            )}
          </Button>
          <Button variant="primary" size="xs" onClick={() => onSaveFile(code, filename)}>
            <Download className="h-3.5 w-3.5" />
            Save File...
          </Button>
        </div>

        <pre className="max-h-[60vh] overflow-auto rounded-lg border border-border bg-background p-3 font-mono text-xs leading-relaxed text-foreground">
          {code}
        </pre>
      </div>
    </ModalDialog>
  );
}
