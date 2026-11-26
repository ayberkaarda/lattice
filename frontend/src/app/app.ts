import { Component } from '@angular/core';
import { RouterLink, RouterOutlet } from '@angular/router';

/** Application shell: skip link, site header and the routed main region. */
@Component({
  selector: 'app-root',
  imports: [RouterLink, RouterOutlet],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {}
