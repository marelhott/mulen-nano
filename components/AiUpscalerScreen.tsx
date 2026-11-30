import { useGeneratedImageDeletion } from '../hooks/useGeneratedImageDeletion';
import React from 'react';
import { Download, X } from 'lucide-react';
import { imageExecutionProvider } from '../services/imageExecution';
import { useImageModelSelection } from './ImageModelSelection';
import { imageModelById, type ImageModelId } from '../constants/imageModels';
import { createThumbnail, saveToGallery } from '../utils/galleryDB';
import { ImageDatabase } from '../utils/imageDatabase';
import { fileToDataUrl } from './styleTransfer/utils';
import { ImageComparisonModal } from './ImageComparisonModal';
import type { ToastType } from './Toast';
import { AtelierEmptyState, AtelierInfoRows, AtelierRightPanel, AtelierSection } from './atelier/AtelierLayout';
import { decideAdaptiveConcurrency, estimateDataUrlBytes, runConcurrentTasks } from '../utils/concurrencyRunner';
import { toUserFacingAiError } from '../utils/aiErrorMessage';
import { upscaleWithKandinsky, type KandinskyScale } from '../services/kandinskyService';

type UpscaleMode = 'detail-enhance' | 'restore' | 'enhance' | 'denoise' | 'upscale-only';
/** Kandinsky nese v id i zvětšení a kreativitu, aby jiné nastavení vytvořilo nový výstup. */
type KandinskyModelId = `kandinsky-sr-${KandinskyScale}x-c${number}`;
type UpscaleModelId = ImageModelId | KandinskyModelId;
type UpscaleEngine = 'models' | 'kandinsky';

function isKandinsky(model: UpscaleModelId): model is KandinskyModelId {
  return model.startsWith('kandinsky-sr-');
}

const DETAIL_ENHANCE_PROMPT = "Upscale this image and intelligently enhance real visible detail only. Improve sharpness, fine texture clarity, edge definition, material detail, and local contrast while preserving the original image faithfully. Do not redesign, repaint, stylize, beautify, relight creatively, add new objects, alter identity, change composition, change colors, or invent details that are not plausibly supported by the source. The result must look like a high-quality technical restoration and detail enhancement, not an AI reinterpretation.";
const UPSCALE_PROMPT = "Upscale this image faithfully without any creative intent. Preserve the original photo as much as possible, only compute necessary artifacts.";
const DENOISE_PROMPT = "Remove noise, grain, compression artifacts, and sensor noise from this image. Make it clean and crisp. Preserve all original details, colors, and subject identity. Do not add creative changes.";
const UPSCALE_ONLY_PROMPT = "Increase the resolution of this image without any AI enhancement, artistic interpretation, or modification. Pure geometric upscaling only. Preserve exact pixel content, colors, and detail as-is.";

type ImageSlot = {
  id: string;
  file: File;
  dataUrl: string;
  width: number;
  height: number;
};

type OutputItem = {
  id: string;
  inputId: string;
  mode: UpscaleMode;
  model: UpscaleModelId;
  inputName: string;
  inputDataUrl: string;
  dataUrl?: string;
  status: 'pending' | 'running' | 'retrying' | 'done' | 'error';
  createdAt: number;
  detailsText?: string;
  error?: string;
  attempt?: number;
  resultWidth?: number;
  resultHeight?: number;
};

function downloadDataUrl(dataUrl: string, fileName: string): void {
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

async function loadImageMeta(dataUrl: string): Promise<{ width: number; height: number }> {
  return await new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.width, height: image.height });
    image.onerror = () => reject(new Error('Nepodařilo se načíst rozměry obrázku.'));
    image.src = dataUrl;
  });
}

function buildOutputId(inputId: string, mode: UpscaleMode, model: UpscaleModelId): string {
  return `${inputId}-${mode}-${model}`;
}

function modeLabel(mode: UpscaleMode): string {
  if (mode === 'detail-enhance') return 'Detail Enhance';
  if (mode === 'restore') return 'Restore';
  if (mode === 'enhance') return 'Enhance';
  if (mode === 'denoise') return 'Denoise';
  return 'Upscale Only';
}

function upscaleModelLabel(model: UpscaleModelId): string {
  if (isKandinsky(model)) {
    const [, scale, creativity] = model.match(/(\d)x-c(\d)/) || [];
    return `Kandinsky SR ${scale}× • kreativita ${creativity}`;
  }
  return imageModelById(model)?.title || model;
}

function outputLabel(mode: UpscaleMode, model: UpscaleModelId): string {
  return isKandinsky(model) ? upscaleModelLabel(model) : `${modeLabel(mode)} • ${upscaleModelLabel(model)}`;
}

function modePrompt(mode: UpscaleMode): string {
  if (mode === 'detail-enhance') return DETAIL_ENHANCE_PROMPT;
  if (mode === 'denoise') return DENOISE_PROMPT;
  if (mode === 'upscale-only') return UPSCALE_ONLY_PROMPT;
  return UPSCALE_PROMPT;
}

function modeDescription(mode: UpscaleMode): string {
  if (mode === 'detail-enhance') return 'Upscale + detail bez kreativity';
  if (mode === 'restore') return 'Opraví artefakty, zachová detail';
  if (mode === 'enhance') return 'AI vylepšení, více kreativity';
  if (mode === 'denoise') return 'Odstraní šum a grain';
  return 'Čisté zvětšení bez AI zásahu';
}

export function AiUpscalerScreen(props: {
  onOpenSettings: () => void;
  onOpenLibrary?: () => void;
  onToast: (toast: { message: string; type: ToastType }) => void;
  theme?: 'dark' | 'light';
}) {
  const { onOpenLibrary, onOpenSettings, onToast, theme = 'dark' } = props;

  const [inputs, setInputs] = React.useState<ImageSlot[]>([]);
  const [scale, setScale] = React.useState<KandinskyScale>(2);
  const [selectedMode, setMode] = React.useState<UpscaleMode>('detail-enhance');
  const [engine, setEngine] = React.useState<UpscaleEngine>('models');
  const [creativity, setCreativity] = React.useState(2);
  const { model: selectedModel, settings } = useImageModelSelection();
  // Kandinsky nemá režimy; pevný režim drží id výstupů nezávislé na skrytém přepínači.
  const mode: UpscaleMode = engine === 'kandinsky' ? 'upscale-only' : selectedMode;
  const model: UpscaleModelId = engine === 'kandinsky' ? `kandinsky-sr-${scale}x-c${creativity}` : selectedModel;
  const actionLabel = engine === 'kandinsky' ? 'Kandinsky' : modeLabel(mode);
  const [isGenerating, setIsGenerating] = React.useState(false);
  const [phase, setPhase] = React.useState<'' | 'queue' | 'running' | 'finalizing'>('');
  const [batchProgress, setBatchProgress] = React.useState<{ current: number; total: number; fileName: string } | null>(null);
  const [outputs, setOutputs] = React.useState<OutputItem[]>([]);
  useGeneratedImageDeletion((ids) => {
    setOutputs((prev) => prev.filter((image) => !ids.has(image.id)));
    setSelectedImage((prev) => prev && ids.has(prev.id) ? null : prev);
  });
  const [selectedImage, setSelectedImage] = React.useState<OutputItem | null>(null);
  const inputFileId = React.useMemo(() => `upscaler-${Math.random().toString(36).slice(2)}`, []);
  const [activeConcurrency, setActiveConcurrency] = React.useState(2);
  const [concurrencyReason, setConcurrencyReason] = React.useState('bezpecny upscale soubeh');

  const phaseLabel =
    phase === 'queue' ? 'Ve frontě' : phase === 'running' ? 'Zpracovávám' : phase === 'finalizing' ? 'Dokončuji' : '';
  const visibleOutputs = React.useMemo(() => {
    return [...outputs].sort((a, b) => b.createdAt - a.createdAt);
  }, [outputs]);

  const pendingCount = React.useMemo(() => {
    return inputs.filter((input) => {
      const expectedId = buildOutputId(input.id, mode, model);
      return !outputs.some(o => o.id === expectedId && o.status === 'done');
    }).length;
  }, [inputs, outputs, mode, model]);
  const runningCount = React.useMemo(() => outputs.filter((item) => item.status === 'running').length, [outputs]);
  const retryingCount = React.useMemo(() => outputs.filter((item) => item.status === 'retrying').length, [outputs]);

  const handleImagesSelected = React.useCallback(async (files: File[]) => {
    const newSlots: ImageSlot[] = [];
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue;
      const dataUrl = await fileToDataUrl(file);
      const meta = await loadImageMeta(dataUrl);
      newSlots.push({
        id: globalThis.crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
        file,
        dataUrl,
        width: meta.width,
        height: meta.height,
      });
      try { await ImageDatabase.add(file, dataUrl, 'reference'); } catch { /* ok */ }
    }
    if (newSlots.length > 0) setInputs(prev => [...prev, ...newSlots]);
  }, []);

  const removeInput = React.useCallback((id: string) => {
    setInputs(prev => prev.filter(i => i.id !== id));
  }, []);

  const handleGenerate = React.useCallback(async () => {
    if (inputs.length === 0) {
      onToast({ type: 'error', message: 'Nejdřív nahraj obrázek.' });
      return;
    }

    const inputsToProcess = inputs.filter(input => {
      const expectedId = buildOutputId(input.id, mode, model);
      return !outputs.some(o => o.id === expectedId && o.status === 'done');
    });

    if (inputsToProcess.length === 0) {
      onToast({ type: 'info', message: `Všechny vstupy už mají hotový ${actionLabel} výstup.` });
      return;
    }

    setIsGenerating(true);
    setPhase('queue');

    const newOutputs: OutputItem[] = inputsToProcess.map(input => ({
      id: buildOutputId(input.id, mode, model),
      inputId: input.id,
      mode,
      model,
      inputName: input.file.name,
      inputDataUrl: input.dataUrl,
      status: 'pending' as const,
      createdAt: Date.now(),
      detailsText: actionLabel,
    }));

    setOutputs(prev => {
      const keep = prev.filter(p => !inputsToProcess.some(inp => p.id === buildOutputId(inp.id, mode, model)));
      return [...keep, ...newOutputs];
    });
    const inputByteSizes = inputsToProcess.map((input) => estimateDataUrlBytes(input.dataUrl));
    const averageBytes = inputByteSizes.length > 0 ? inputByteSizes.reduce((sum, value) => sum + value, 0) / inputByteSizes.length : 0;
    const maxBytes = inputByteSizes.length > 0 ? Math.max(...inputByteSizes) : 0;
    // Kandinsky běží na jediné kartě, souběh by jen stál ve frontě.
    const decision = isKandinsky(model)
      ? { concurrency: 1, reason: 'jedna grafická karta na Modalu' }
      : decideAdaptiveConcurrency({ section: 'upscaler', itemCount: inputsToProcess.length, averageBytes, maxBytes });
    setActiveConcurrency(decision.concurrency);
    setConcurrencyReason(decision.reason);

    try {
      const results = await runConcurrentTasks({
        items: inputsToProcess,
        concurrency: decision.concurrency,
        onTaskStateChange: ({ index, status, attempt }) => {
          const input = inputsToProcess[index];
          if (!input) return;
          const label = outputLabel(mode, model);
          if (status === 'running' || status === 'retrying') setPhase('running');
          setOutputs(prev => prev.map(o =>
            o.id === buildOutputId(input.id, mode, model)
              ? {
                  ...o,
                  status: status === 'done' ? 'done' : status === 'error' ? 'error' : status,
                  error: status === 'error' ? o.error : undefined,
                  attempt,
                  detailsText:
                    status === 'retrying'
                      ? `${label} • opakuji ${Math.min(attempt, 3)}/3…`
                      : `${label} • odesílám…`,
                }
              : o
          ));
        },
        onProgress: ({ completed, failed, running, retrying }) => {
          const progressIndex = Math.min(inputsToProcess.length - 1, Math.max(0, completed + failed));
          const active = inputsToProcess[progressIndex] || inputsToProcess[0];
          setBatchProgress({
            current: Math.min(inputsToProcess.length, completed + failed + running + retrying),
            total: inputsToProcess.length,
            fileName: active?.file.name || '',
          });
        },
        worker: async (input) => {
          const modelName = model;
          const result = isKandinsky(modelName)
            ? { imageBase64: await upscaleWithKandinsky(input.dataUrl, scale, creativity) }
            : await imageExecutionProvider({ model: modelName, settings }).generateImage(
                [{ data: input.dataUrl, mimeType: input.file.type }],
                modePrompt(mode),
                scale === 4 ? '2K' : '1K',
                undefined,
                false
              );

          const dims = await loadImageMeta(result.imageBase64);

          setOutputs(prev => prev.map(o =>
            o.id === buildOutputId(input.id, mode, model)
              ? {
                  ...o,
                  dataUrl: result.imageBase64,
                  status: 'done',
                  detailsText: `${outputLabel(mode, model)} • ${dims.width}×${dims.height}`,
                  resultWidth: dims.width,
                  resultHeight: dims.height,
                  attempt: 1,
                }
              : o
          ));

          try {
            const thumb = await createThumbnail(result.imageBase64, 420);
            await saveToGallery({
              id: buildOutputId(input.id, mode, model),
              url: result.imageBase64,
              thumbnail: thumb,
              prompt: isKandinsky(modelName) ? upscaleModelLabel(modelName) : `${modeLabel(mode)} — ${modePrompt(mode).slice(0, 80)}`,
              params: { engine: modelName, modelLabel: upscaleModelLabel(model), mode, scale, operation: 'upscale' },
            });
          } catch {
            // ignored: gallery save is best-effort for upscale outputs
          }

          return { result, dims };
        },
      });

      let completed = 0;
      let failed = 0;

      results.forEach((entry) => {
        const input = inputsToProcess[entry.index];
        if (!input) return;
        if (entry.status === 'fulfilled') {
          completed += 1;
          setOutputs(prev => prev.map(o =>
            o.id === buildOutputId(input.id, mode, model)
              ? { ...o, attempt: entry.attempts }
              : o
          ));
          return;
        }

        failed += 1;
        setOutputs(prev => prev.map(o =>
          o.id === buildOutputId(input.id, mode, model)
            ? {
                ...o,
                status: 'error',
                error: toUserFacingAiError(entry.error, 'Upscaling selhal.'),
                detailsText: input.file.name,
                attempt: entry.attempts,
              }
            : o
        ));
      });

      if (completed > 0 && failed === 0) {
        onToast({ type: 'success', message: inputsToProcess.length === 1 ? `${actionLabel} hotový.` : `${actionLabel} dokončen pro ${completed} soub.` });
      } else if (completed > 0) {
        onToast({ type: 'warning', message: `Hotovo ${completed}/${inputsToProcess.length}. ${failed} selhalo.` });
      } else {
        onToast({ type: 'error', message: 'Všechny selhaly.' });
      }
    } finally {
      setIsGenerating(false);
      setPhase('');
      setBatchProgress(null);
    }
  }, [actionLabel, creativity, inputs, mode, model, onToast, outputs, scale, settings]);

  const findInputForOutput = (output: OutputItem): ImageSlot | undefined => {
    return inputs.find(i => i.id === output.inputId);
  };

  return (
    <div className="flex-1 relative flex min-w-0 canvas-surface h-full overflow-hidden">
      <aside className="w-[360px] shrink-0 h-full overflow-y-auto custom-scrollbar cairn-panel-left text-[11px]" style={theme === 'dark' ? {backdropFilter:"blur(32px) saturate(200%)",background:"linear-gradient(160deg,rgba(32,44,24,0.94) 0%,rgba(20,28,15,0.96) 100%)",boxShadow:"4px 0 48px rgba(0,0,0,0.50), inset 0 0 120px rgba(125,154,100,0.08)"} : {background:"#ffffff",borderRight:"1px solid #cdd8ba"}}>
        <div className="p-6 flex flex-col gap-6 min-h-full">
          <div className="flex items-center gap-2">
            <div className="w-1.5 h-4 bg-[#a8bf8f] rounded-full shadow-[0_0_10px_rgba(168,191,143,0.5)]" />
            <h2 className="text-[11px] font-[900] uppercase tracking-[0.3em] text-gray-200">AI Upscaler</h2>
          </div>

          <button
            type="button"
            onClick={handleGenerate}
            disabled={inputs.length === 0 || isGenerating}
            className="mn-action-primary ambient-glow glow-green glow-weak"
          >
            {isGenerating
              ? `${actionLabel} • ${phaseLabel || '…'}`
              : `${actionLabel} ${scale}× • ${Math.max(1, pendingCount || inputs.length)} zbývá`
            }
          </button>

          <div className="space-y-2">
            <div className="mn-section-label">Nástroj</div>
            <div className="grid grid-cols-2 gap-1.5">
              {([['models', 'AI modely'], ['kandinsky', 'Kandinsky SR']] as const).map(([value, label]) => (
                <button key={value} type="button" aria-pressed={engine === value} disabled={isGenerating}
                  onClick={() => { setEngine(value); if (value === 'models' && scale === 1) setScale(2); }}
                  className={`mn-option-button mn-upscale-scale ${engine === value ? 'mn-option-button-active' : ''}`}>{label}</button>
              ))}
            </div>
          </div>

          {engine === 'kandinsky' ? (
            <div className="space-y-2">
              <label htmlFor="kandinsky-creativity" className="mn-section-label flex justify-between">
                <span>Kreativita</span><span>{creativity}</span>
              </label>
              <input id="kandinsky-creativity" type="range" min={0} max={8} step={1} value={creativity} disabled={isGenerating}
                onChange={(e) => setCreativity(Number(e.target.value))} className="w-full accent-[var(--accent)]" />
              <p className="text-[10px] leading-snug text-[var(--text-secondary)]">
                Níže = věrnější předloze, výše = víc domyšlených detailů. První obrázek po pauze trvá déle (start karty).
              </p>
            </div>
          ) : (
          <div className="space-y-2">
            <div className="mn-section-label">Režim</div>
            <div className="grid grid-cols-2 gap-1.5">
              {(['detail-enhance', 'restore', 'enhance', 'denoise', 'upscale-only'] as const).map(m => (
                <button key={m} type="button" onClick={() => setMode(m)}
                  className={`mn-option-button mn-upscale-mode ${mode === m ? 'mn-option-button-active' : ''}`}>
                  <div className="text-[11px] font-semibold">{modeLabel(m)}</div>
                  <div className="mt-1 text-[10px] opacity-75 leading-snug">{modeDescription(m)}</div>
                </button>
              ))}
            </div>
          </div>

          )}

          <div className="space-y-2">
            <div className="mn-section-label">Zvětšení</div>
            <div className="flex items-center justify-between gap-1.5 bg-transparent pt-1">
              {((engine === 'kandinsky' ? [1, 2, 4] : [2, 4]) as KandinskyScale[]).map(v => (
                <button key={v} type="button" onClick={() => setScale(v)}
                  className={`mn-option-button mn-upscale-scale flex-1 ${scale === v ? 'mn-option-button-active' : ''}`}>{v}×</button>
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <h3 className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-secondary)] flex items-center justify-between">
              <span>Vstupní obrázky</span>
              <span className="text-[9px] text-[var(--text-secondary)]">{inputs.length}</span>
            </h3>
            <div className="mn-upload-zone">
              {inputs.length === 0 ? (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-center cursor-pointer" onClick={() => document.getElementById(inputFileId)?.click()}>
                  <span className="text-[var(--text-secondary)] text-lg transition-colors">+</span>
                  <input id={inputFileId} type="file" multiple accept="image/*" className="hidden"
                    onChange={(e) => { const f = e.target.files; if (f) handleImagesSelected(Array.from(f)); e.currentTarget.value = ''; }} />
                </div>
              ) : (
                <div className="p-1 grid grid-cols-4 gap-1">
                  {inputs.map(img => (
                    <div key={img.id} className="mn-upload-thumb group">
                      <img src={img.dataUrl} className="w-full h-full object-cover opacity-80 group-hover:opacity-100" alt={img.file.name} />
                      <button onClick={(e) => { e.stopPropagation(); removeInput(img.id); }}
                        className="absolute top-0 right-0 p-0.5 bg-black/60 text-white opacity-0 group-hover:opacity-100">
                        <X className="w-2.5 h-2.5" />
                      </button>
                    </div>
                  ))}
                  <label className="mn-upload-tile">
                    <span className="text-[var(--text-secondary)]">+</span>
                    <input type="file" multiple accept="image/*" className="hidden"
                      onChange={(e) => { const f = e.target.files; if (f) handleImagesSelected(Array.from(f)); e.currentTarget.value = ''; }} />
                  </label>
                </div>
              )}
            </div>
          </div>

          <button type="button" onClick={onOpenSettings}
            className="w-full px-3 py-2 rounded-lg border border-[rgba(168,191,143,0.18)] bg-[rgba(24,34,18,0.70)] backdrop-blur-sm text-[10px] font-bold uppercase tracking-widest text-white/70 hover:text-white transition-colors">
            Settings
          </button>
        </div>
      </aside>

      <section className="flex-1 min-w-0 flex flex-col h-full overflow-y-auto custom-scrollbar">
        <div className="p-6">
          {visibleOutputs.length > 0 ? (
            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3">
              {visibleOutputs.map(output => {
                const isDone = output.status === 'done' && !!output.dataUrl;
                return (
                  <div key={output.id} className="rounded-2xl overflow-hidden border border-[rgba(168,191,143,0.18)]">
                    <button type="button" onClick={() => { if (!isDone || !output.dataUrl) return; setSelectedImage(output); }}
                      className="w-full text-left cursor-zoom-in">
                      <div className="w-full aspect-square bg-black/20">
                        {isDone && output.dataUrl ? (
                          <img src={output.dataUrl} alt={output.inputName} className="w-full h-full object-cover" />
                        ) : output.status === 'error' ? (
                          <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center bg-black/80 backdrop-blur-sm">
                            <div className="w-10 h-10 bg-red-500/20 text-red-500 border border-red-500/30 rounded-md flex items-center justify-center mb-4">
                              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M6 18L18 6M6 6l12 12" /></svg>
                            </div>
                            <p className="text-[10px] font-bold text-red-400 leading-relaxed max-w-[150px]">{output.error || 'Selhalo'}</p>
                          </div>
                        ) : (
                          <div className="w-full h-full flex flex-col items-center justify-center bg-black/60 backdrop-blur-md px-6 transition-all duration-300">
                            <div className="w-full max-w-[200px] space-y-3">
                              <div className="relative h-[2px] bg-gray-800 rounded-full overflow-hidden">
                                <div className="absolute inset-y-0 left-0 bg-[#a8bf8f] rounded-full shadow-[0_0_10px_rgba(168,191,143,0.5)]"
                                  style={{ width: '0%', animation: 'growWidth 10s cubic-bezier(0.4, 0, 0.2, 1) forwards' }} />
                              </div>
                              <div className="text-center">
                                <span className="text-[10px] text-[#a8bf8f] font-bold tracking-widest uppercase animate-pulse">
                                  {output.status === 'retrying' ? `Opakuji ${Math.min(output.attempt || 2, 3)}/3...` : 'Generuji...'}
                                </span>
                              </div>
                            </div>
                          </div>
                        )}
                        <style>{`@keyframes growWidth { 0% { width: 0%; } 10% { width: 15%; } 40% { width: 50%; } 70% { width: 80%; } 100% { width: 95%; } }`}</style>
                      </div>
                    </button>
                    <div className="p-3 bg-[rgba(24,34,18,0.70)] backdrop-blur-sm flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="text-[9px] font-bold text-white truncate">{output.inputName}</div>
                        <div className="text-[8px] text-white/40 uppercase tracking-wider">{outputLabel(output.mode, output.model)}</div>
                        <div className="text-[8px] text-white/30 truncate">{output.detailsText || ''}</div>
                      </div>
                      {isDone && output.dataUrl ? (
                        <button type="button" onClick={e => { e.stopPropagation(); downloadDataUrl(output.dataUrl!, `${output.inputName.replace(/\.[^.]+$/, '')}-${isKandinsky(output.model) ? output.model : modeLabel(output.mode).toLowerCase()}.${output.dataUrl!.startsWith('data:image/jpeg') ? 'jpg' : 'png'}`); }}
                          className="shrink-0 p-1.5 rounded-lg hover:bg-[rgba(45,62,33,0.70)] transition-colors text-white/50 hover:text-white" title="Stáhnout">
                          <Download className="w-3.5 h-3.5" strokeWidth={1.6} />
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <AtelierEmptyState
              title="Zatím žádné vygenerované obrázky"
              description="Nahraj obrázky vlevo a spusť Restore nebo Enhance."
            />
          )}
        </div>
      </section>

      <AtelierRightPanel onOpenLibrary={onOpenLibrary} modelSelector={engine === 'models'}>
        <AtelierSection title="Stav úlohy">
          <AtelierInfoRows
            rows={[
              { label: 'Režim', value: engine === 'kandinsky' ? 'Super-resolution' : modeLabel(mode) },
              { label: 'Model', value: upscaleModelLabel(model) },
              { label: 'Zvětšení', value: `${scale}×` },
              { label: 'Vstupů', value: inputs.length },
              { label: 'Čeká', value: pendingCount },
              { label: 'Běží', value: runningCount },
              { label: 'Retry', value: retryingCount },
              { label: 'Souběh', value: activeConcurrency },
              { label: 'Hotovo', value: outputs.filter(o => o.status === 'done').length },
            ]}
          />
          {batchProgress ? (
            <div className="rounded-md border border-[rgba(168,191,143,0.18)] bg-[rgba(28,40,20,0.70)] px-3 py-2 text-[8px] font-medium leading-relaxed text-[var(--text-secondary)]">
              {batchProgress.current}/{batchProgress.total} • {batchProgress.fileName}
            </div>
          ) : null}
          <div className="rounded-md border border-[rgba(168,191,143,0.12)] bg-[rgba(20,28,15,0.55)] px-3 py-2 text-[8px] leading-relaxed text-[var(--text-3)]">
            Auto souběh: {activeConcurrency} • {concurrencyReason}
          </div>
        </AtelierSection>
      </AtelierRightPanel>

      <ImageComparisonModal
        isOpen={!!selectedImage}
        onClose={() => setSelectedImage(null)}
        generatedImage={selectedImage?.dataUrl || null}
        originalImage={selectedImage ? findInputForOutput(selectedImage)?.dataUrl || null : null}
        prompt={isKandinsky(selectedImage?.model ?? model) ? upscaleModelLabel(selectedImage?.model ?? model) : modePrompt(selectedImage?.mode ?? mode)}
        timestamp={selectedImage?.createdAt}
        resolution={selectedImage?.resultWidth && selectedImage?.resultHeight
          ? `${selectedImage.resultWidth}×${selectedImage.resultHeight}`
          : scale === 4 ? '2K' : '1K'}
      />
    </div>
  );
}
