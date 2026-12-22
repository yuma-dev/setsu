import "@fontsource-variable/inter";
import ReactDOM from "react-dom/client";
import MixPage from "../MixPage";
import MixRail from "../MixRail";
import logo from "./logo.png";
// tokens and the rail rows only, setsu's own stylesheet is far bigger than this window needs
import "./app.css";

function App() {
  return (
    <div className="ma">
      <header className="ma-bar">
        <img src={logo} alt="" width={18} height={18} />
        <span>Setsu Mix</span>
      </header>
      <aside className="ma-rail">
        <MixRail />
      </aside>
      <MixPage />
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
