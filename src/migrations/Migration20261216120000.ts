import { Migration } from '@mikro-orm/migrations';

/** Deux ambassades (FR / internationale) : les demandes et corporations existantes sont rattachées à l'ambassade FR. */
export class Migration20261216120000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table \`diplomatie_corporation\` add \`ambassade\` enum('fr', 'international') not null default 'fr';`);
    this.addSql(`alter table \`diplomatie_demande\` add \`ambassade\` enum('fr', 'international') not null default 'fr';`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table \`diplomatie_corporation\` drop column \`ambassade\`;`);
    this.addSql(`alter table \`diplomatie_demande\` drop column \`ambassade\`;`);
  }

}
