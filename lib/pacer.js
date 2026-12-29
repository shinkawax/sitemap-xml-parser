'use strict';

const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Hands out request slots so that at most `limit` are in use at once.
 * A released slot rests for `delay` ms before it can be used again.
 */
class Pacer {
    constructor(limit, delay) {
        this.limit = limit;
        this.delay = delay;
        this.active = 0;
        this.restingUntil = [];
        this.pausedUntil = 0;
        this.slowdowns = 0;
        this.stopped = false;
        this.queue = [];
        this.timer = null;
    }

    /**
     * Wait for a free slot. Resolves to null when the pacer is stopped, otherwise
     * to a ticket for slowDown(). `first` puts the request ahead of those waiting.
     */
    acquire(first = false) {
        return new Promise((resolve) => {
            if (first) this.queue.unshift(resolve);
            else this.queue.push(resolve);
            this._pump();
        });
    }

    release() {
        this.active--;
        if (this.delay > 0) this.restingUntil.push(performance.now() + this.delay);
        this._pump();
    }

    /** Start no request for the next `ms` milliseconds. */
    pause(ms) {
        this.pausedUntil = Math.max(this.pausedUntil, performance.now() + ms);
    }

    /**
     * Halve the number of slots. Requests that were already running at the last
     * slowdown are ignored, so a burst of rejections counts only once.
     */
    slowDown(ticket) {
        if (ticket !== this.slowdowns) return;
        this.slowdowns++;
        if (this.limit !== Infinity) {
            this.limit = Math.max(1, Math.floor(this.limit / 2));
        } else if (this.active > 1) {
            this.limit = Math.floor(this.active / 2);
        }
    }

    /** Turn away everything that is waiting, now and later. */
    stop() {
        this.stopped = true;
        this._pump();
    }

    _pump() {
        clearTimeout(this.timer);
        if (this.stopped) {
            this.queue.splice(0).forEach(resolve => resolve(null));
            return;
        }
        const now = performance.now();
        this.restingUntil = this.restingUntil.filter(time => time > now);
        while (this.queue.length > 0) {
            // The timer exists only while something is waiting, so it never delays process exit.
            if (this.pausedUntil > now) {
                this._pumpAt(this.pausedUntil, now);
                return;
            }
            if (this.active + this.restingUntil.length >= this.limit) {
                if (this.restingUntil.length > 0) this._pumpAt(this.restingUntil[0], now);
                return;
            }
            this.active++;
            this.queue.shift()(this.slowdowns);
        }
    }

    _pumpAt(time, now) {
        this.timer = setTimeout(() => this._pump(), Math.min(Math.ceil(time - now), MAX_TIMER_MS));
    }
}

module.exports = Pacer;
