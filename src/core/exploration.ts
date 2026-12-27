// Compare whole turns, not individual calls. Multiple identical calls in
// parallel count as one turn. Only bounded ephemeral fingerprints enter here.
const readers=new Set(['read','grep','find','ls']);
export class ExplorationWatch {
  private pending=new Map<string,string>();
  private results:string[]=[];
  private history:string[]=[];
  private mixed=false;
  private warned=false;
  private escalated=false;
  start(id:string,name:string,key?:string) {
    if(!key || !readers.has(name) || this.pending.has(id) || this.pending.size+this.results.length>=32) {
      this.mixed=true;return;
    }
    this.pending.set(id,key);
  }
  end(id:string,result?:string) {
    const key=this.pending.get(id);
    this.pending.delete(id);
    if(!result || !key) {this.mixed=true;return;}
    this.results.push(key+':'+result);
  }
  finish(): 'guide'|'escalate'|undefined {
    const whole=!this.mixed && this.pending.size===0 && this.results.length>0;
    const signature=whole?this.results.sort().join(','):'';
    this.pending.clear();this.results=[];this.mixed=false;
    if(!signature) {this.history=[];this.warned=this.escalated=false;return;}
    this.history.push(signature);
    if(this.history.length>15) this.history.shift();
    const h=this.history;
    for(let period=1;period<=3;period++) {
      let equal=0;
      for(let i=h.length-1;i>=period && h[i]===h[i-period];i--) equal++;
      if(equal<period*2) continue;
      if(!this.warned) {this.warned=true;return 'guide';}
      if(!this.escalated && equal>=period*4) {this.escalated=true;return 'escalate';}
      return;
    }
    // A partially repeated alternating pattern is not a new episode.
    if(!h.slice(-4,-1).includes(signature)) this.warned=this.escalated=false;
  }
}
