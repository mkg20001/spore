import React from 'react';
import ReactDOM from 'react-dom/client';
import { ListenerApp } from '../src/listen/ListenerApp';
import '../src/listen/listen.css';

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <ListenerApp />
  </React.StrictMode>
);
