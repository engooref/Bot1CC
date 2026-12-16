// src/entities/TicketType.js
import { Entity, PrimaryKey, Property } from '@mikro-orm/core';

@Entity({ tableName: 'ticket_type' })
export class TicketType {

  @PrimaryKey()
  id! : number;

  @Property({ length: 255 })
  name;

  @Property({ type: 'bigint' })
  roleAuth: string;

  /** Faux : le type n'est pas proposé dans le menu de création de ticket (réglé sur le site, utilisable par le bot seul). */
  @Property({ type: 'boolean', default: true })
  userSelectable: boolean = true;

  /**
   * @param {string} name
   * @param {string|number} roleAuth
   */
  constructor(name : string, roleAuth : bigint) {
    this.name = name;
    this.roleAuth = roleAuth ? roleAuth.toString() : '';
  }

  toString() {
    return this.name;
  }
}
