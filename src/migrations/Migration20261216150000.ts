import { Migration } from '@mikro-orm/migrations';

/** Notes internes du staff diplomatique, par corporation. */
export class Migration20261216150000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table \`diplomatie_note\` (\`id\` int unsigned not null auto_increment primary key, \`guild_id\` varchar(20) not null, \`corporation_id\` int not null, \`author_id\` varchar(20) not null, \`content\` text not null, \`created_at\` datetime not null) default character set utf8mb4 engine = InnoDB;`);
    this.addSql(`alter table \`diplomatie_note\` add index \`diplomatie_note_guild_corporation_index\`(\`guild_id\`, \`corporation_id\`);`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists \`diplomatie_note\`;`);
  }

}
