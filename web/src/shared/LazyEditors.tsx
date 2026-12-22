import {lazy, Suspense, type ComponentProps} from 'react';
import {LazyLoadBoundary, LazyLoadFailure} from './LazyLoadBoundary';
import {Spin} from './ui';

const FileEditor = lazy(() => import('./CodeEditor'));
const QueryEditor = lazy(() => import('./SQLInput'));

export function CodeEditor(props: ComponentProps<typeof FileEditor>) {
  return <LazyLoadBoundary fallback={<LazyLoadFailure/>}>
    <Suspense fallback={<Spin/>}><FileEditor {...props}/></Suspense>
  </LazyLoadBoundary>;
}

export function SQLInput(props: ComponentProps<typeof QueryEditor>) {
  return <LazyLoadBoundary fallback={<LazyLoadFailure/>}>
    <Suspense fallback={<Spin/>}><QueryEditor {...props}/></Suspense>
  </LazyLoadBoundary>;
}
