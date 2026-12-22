import Editor,{loader} from '@monaco-editor/react';
import * as monaco from 'monaco-editor/editor/editor.api.js';
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker';
import 'monaco-editor/editor/contrib/suggest/browser/suggestController.js';
import 'monaco-editor/editor/contrib/find/browser/findController.js';
import 'monaco-editor/editor/contrib/hover/browser/hoverContribution.js';
import 'monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js';
import 'monaco-editor/editor/contrib/folding/browser/folding.js';

// Monaco snapshots registered services when the first editor is created.
const scope=globalThis as typeof globalThis & {MonacoEnvironment?:{getWorker:()=>Worker}};
scope.MonacoEnvironment={getWorker:()=>new EditorWorker()};
loader.config({monaco});
export {Editor,monaco};
