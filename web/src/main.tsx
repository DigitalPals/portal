import { render } from "solid-js/web";
import "./styles/fonts.css";
import "./styles/base.css";
import "./styles/ui.css";
import "./styles/shell.css";
import { App } from "./shell/App";

render(() => <App />, document.getElementById("root")!);
