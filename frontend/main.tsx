import { Component, StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles/styles.css';
import './styles/operations.css';
import './styles/dashboard.css';
import './styles/activity.css';

/** Keeps the console usable if one view fails to render; polling resumes after navigation. */
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidMount() {
    window.addEventListener('hashchange', () => this.state.failed && this.setState({ failed: false }));
  }
  render() {
    if (this.state.failed)
      return (
        <div className="alert down" role="alert" style={{ margin: 20 }}>
          <strong>This view could not be displayed.</strong> <a href="#/">Return to the overview</a> or reload the page. Monitoring is unaffected.
        </div>
      );
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Boundary>
      <App />
    </Boundary>
  </StrictMode>,
);
