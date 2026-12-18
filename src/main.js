import { createApp } from 'vue';
import App from './App.vue';
import { applyAgentColors } from './agents.js';
import './style.scss';

applyAgentColors();
createApp(App).mount('#app');
